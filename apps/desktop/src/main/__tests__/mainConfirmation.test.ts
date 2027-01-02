import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUSH_FORWARD_ALLOWLIST, REMOTE_INVOKE_ALLOWLIST } from '@cindy/device-link';
import {
  MAIN_CONFIRMATION_ANSWER_CHANNEL,
  MAIN_CONFIRMATION_DISMISSED_CHANNEL,
  MAIN_CONFIRMATION_READY_CHANNEL,
  MAIN_CONFIRMATION_REQUEST_CHANNEL,
  type MainConfirmationRequest,
} from '../../shared/mainConfirmation.js';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>(),
  windowByContents: new WeakMap<object, object>(),
  invalidatedListeners: new Set<() => void>(),
  ownerKey: 'cloud:user-1:1',
  boundaryPending: false,
  trustedEvent: true,
  trustedWindows: new WeakSet<object>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: (contents: object) => state.windowByContents.get(contents) ?? null,
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      state.handlers.delete(channel);
    },
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      let set = state.listeners.get(channel);
      if (!set) {
        set = new Set();
        state.listeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      state.listeners.get(channel)?.delete(listener);
    },
  },
}));

vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.ownerKey,
  isAppSessionBoundaryPending: () => state.boundaryPending,
  onAppSessionInvalidated: (listener: () => void) => {
    state.invalidatedListeners.add(listener);
    return () => {
      state.invalidatedListeners.delete(listener);
    };
  },
}));

vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: { trusted?: boolean }) => {
    if (!state.trustedEvent || event?.trusted === false) {
      throw new Error('PERMISSION_DENIED');
    }
  },
  guardTrustedAppRendererIpcOnEvent: (event: { trusted?: boolean }) =>
    Boolean(state.trustedEvent && event?.trusted !== false),
  isTrustedAppRendererWindow: (win: object | null | undefined) =>
    Boolean(win && state.trustedWindows.has(win)),
}));

import {
  cancelAllMainConfirmations,
  confirmInWindow,
  confirmThreeInWindow,
  isMainConfirmationHostReady,
  isMainConfirmationHostWindow,
  isMainConfirmationHostWindowUrl,
  registerMainConfirmationIpc,
  showNoticeInWindow,
} from '../mainConfirmation.js';

function createWindowFixture(options: {
  id?: number;
  url?: string;
  trusted?: boolean;
  loading?: boolean;
  minimized?: boolean;
} = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const contents = Object.assign(new EventEmitter(), {
    id: options.id ?? 42,
    mainFrame: { url: options.url ?? 'http://localhost:5173/#/settings' },
    getURL: () => options.url ?? 'http://localhost:5173/#/settings',
    isLoadingMainFrame: () => options.loading ?? false,
    isDestroyed: () => false,
    send: vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    }),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isMinimized: vi.fn(() => options.minimized ?? false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  });
  state.windowByContents.set(contents, win);
  if (options.trusted !== false) state.trustedWindows.add(win);
  return {
    win: win as unknown as BrowserWindow,
    raw: win,
    contents,
    sent,
    lastRequest: () =>
      sent.filter((item) => item.channel === MAIN_CONFIRMATION_REQUEST_CHANNEL).at(-1)
        ?.payload as MainConfirmationRequest | undefined,
  };
}

function answer(senderId: number, requestId: unknown, choice: unknown, trusted = true) {
  const handler = state.handlers.get(MAIN_CONFIRMATION_ANSWER_CHANNEL);
  if (!handler) throw new Error('handler not registered');
  return handler({ sender: { id: senderId }, trusted }, requestId, choice);
}

beforeEach(() => {
  state.handlers.clear();
  state.listeners.clear();
  state.invalidatedListeners.clear();
  state.ownerKey = 'cloud:user-1:1';
  state.boundaryPending = false;
  state.trustedEvent = true;
  registerMainConfirmationIpc();
});

afterEach(() => {
  cancelAllMainConfirmations();
  vi.useRealTimers();
});

describe('mainConfirmation unified window confirmation layer', () => {
  it('keeps window confirmation channels strictly local and off remote allowlists', () => {
    for (const channel of [
      MAIN_CONFIRMATION_REQUEST_CHANNEL,
      MAIN_CONFIRMATION_DISMISSED_CHANNEL,
      MAIN_CONFIRMATION_ANSWER_CHANNEL,
      MAIN_CONFIRMATION_READY_CHANNEL,
    ]) {
      expect(REMOTE_INVOKE_ALLOWLIST.has(channel)).toBe(false);
      expect(PUSH_FORWARD_ALLOWLIST.has(channel)).toBe(false);
    }
  });

  it('tracks live MainConfirmationHost readiness across mount, unmount, untrusted events, and navigation', () => {
    const fixture = createWindowFixture({ id: 61 });
    const emitReady = (ready: unknown, trusted = true) => {
      for (const listener of state.listeners.get(MAIN_CONFIRMATION_READY_CHANNEL) ?? []) {
        listener({ sender: fixture.contents, trusted }, ready);
      }
    };

    expect(isMainConfirmationHostWindow(fixture.win)).toBe(true);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(false);

    emitReady(true, false);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(false);

    emitReady(true, true);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(true);

    fixture.contents.emit('did-start-navigation', {}, 'http://localhost:5173/#/same', true, true);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(true);

    fixture.contents.emit('did-start-navigation', {}, 'http://localhost:5173/', false, true);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(false);

    emitReady(true, true);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(true);
    emitReady(false, true);
    expect(isMainConfirmationHostReady(fixture.win)).toBe(false);

    emitReady(true, true);
    fixture.raw.emit('close');
    expect(isMainConfirmationHostReady(fixture.win)).toBe(false);
  });

  it('sends a passing notice only to a window that can show it and expects no answer', () => {
    const fixture = createWindowFixture({ id: 62 });
    expect(showNoticeInWindow(fixture.win, 'Not switched')).toBe(false);
    expect(showNoticeInWindow(null, 'Not switched')).toBe(false);
    for (const listener of state.listeners.get(MAIN_CONFIRMATION_READY_CHANNEL) ?? [])
      listener({ sender: fixture.contents, trusted: true }, true);
    state.boundaryPending = true;
    expect(showNoticeInWindow(fixture.win, 'Not switched')).toBe(false);
    state.boundaryPending = false;
    expect(fixture.sent).toEqual([]);
    expect(showNoticeInWindow(fixture.win, 'Not switched')).toBe(true);
    const request = fixture.lastRequest()!;
    expect(request).toMatchObject({ title: 'Not switched', notice: true });
    expect(answer(62, request.requestId, 'confirm')).toBe(false);
  });

  it('distinguishes confirmation-host windows from auxiliary and loading windows', () => {
    expect(isMainConfirmationHostWindowUrl('http://localhost:5173/#/settings')).toBe(true);
    expect(isMainConfirmationHostWindowUrl('http://localhost:5173/?secondaryWindow=1#/chat')).toBe(true);
    expect(isMainConfirmationHostWindowUrl('file:///app/index.html?sidebarWindow=1#/sidebar-window')).toBe(true);
    for (const query of [
      'view=voice-input-overlay',
      'resourceUsageWindow=1',
      'cloudLoginWindow=1',
      'deviceTerminal=1',
      'remoteDesktopViewer=1',
      'quotaTray=1',
      'regionScreenshot=1',
      'mode=direct',
    ]) {
      expect(isMainConfirmationHostWindowUrl(`http://localhost:5173/?${query}`)).toBe(false);
    }

    const loading = createWindowFixture({ loading: true });
    expect(isMainConfirmationHostWindow(loading.win)).toBe(false);
    const untrusted = createWindowFixture({ trusted: false });
    expect(isMainConfirmationHostWindow(untrusted.win)).toBe(false);
    const auxiliary = createWindowFixture({ url: 'http://localhost:5173/?resourceUsageWindow=1' });
    expect(isMainConfirmationHostWindow(auxiliary.win)).toBe(false);
  });

  it('delivers two-button and three-button confirmations and validates sender ownership and choice', async () => {
    const fixture = createWindowFixture({ id: 77, minimized: true });
    const pendingTwo = confirmInWindow(fixture.win, {
      title: 'Delete cache',
      message: 'Clear cached files?',
      detail: '/tmp/cache',
      confirmText: 'Clear',
      cancelText: 'Cancel',
      confirmVariant: 'destructive',
      bringToFront: true,
    });

    expect(fixture.raw.restore).toHaveBeenCalledOnce();
    expect(fixture.raw.show).toHaveBeenCalledOnce();
    expect(fixture.raw.focus).toHaveBeenCalledOnce();

    const reqTwo = fixture.lastRequest()!;
    expect(reqTwo).toMatchObject({
      title: 'Delete cache',
      message: 'Clear cached files?',
      detail: '/tmp/cache',
      confirmText: 'Clear',
      cancelText: 'Cancel',
      confirmVariant: 'destructive',
    });

    expect(() => answer(77, reqTwo.requestId, 'confirm', false)).toThrow('PERMISSION_DENIED');
    expect(answer(999, reqTwo.requestId, 'confirm')).toBe(false);
    expect(answer(77, reqTwo.requestId, 'tertiary')).toBe(false);
    expect(answer(77, reqTwo.requestId, 'bogus')).toBe(false);
    expect(answer(77, '', 'confirm')).toBe(false);
    expect(answer(77, reqTwo.requestId, 'confirm')).toBe(true);
    expect(await pendingTwo).toBe(true);

    const pendingThree = confirmThreeInWindow(fixture.win, {
      title: 'Select directory',
      message: 'Choose review workspace',
      detail: '/repo',
      confirmText: 'Choose folder',
      tertiaryText: 'Review current',
      cancelText: 'Cancel',
    });
    const reqThree = fixture.lastRequest()!;
    expect(reqThree.tertiaryText).toBe('Review current');
    expect(answer(77, reqThree.requestId, 'tertiary')).toBe(true);
    expect(await pendingThree).toBe('tertiary');
  });

  it.each([
    'abort',
    'close',
    'destroyed',
    'render-process-gone',
    'navigation',
    'session-invalidated',
    'timeout',
  ] as const)('auto-cancels and dismisses pending confirmation on %s', async (reason) => {
    vi.useFakeTimers();
    const fixture = createWindowFixture({ id: 55 });
    const controller = new AbortController();
    const pending = confirmInWindow(
      fixture.win,
      { title: 'Confirm', message: 'Proceed?', timeoutMs: 1_000 },
      controller.signal,
    );
    const requestId = fixture.lastRequest()!.requestId;

    fixture.contents.emit('did-start-navigation', {}, 'http://localhost:5173/#/other', true, true);
    fixture.contents.emit('did-start-navigation', {}, 'http://localhost:5173/sub', false, false);

    if (reason === 'abort') controller.abort();
    else if (reason === 'close') fixture.raw.emit('close');
    else if (reason === 'destroyed') fixture.contents.emit('destroyed');
    else if (reason === 'render-process-gone') fixture.contents.emit('render-process-gone');
    else if (reason === 'navigation')
      fixture.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    else if (reason === 'session-invalidated') {
      for (const listener of state.invalidatedListeners) listener();
    } else if (reason === 'timeout') {
      await vi.advanceTimersByTimeAsync(1_000);
    }

    expect(await pending).toBe(false);
    expect(answer(55, requestId, 'confirm')).toBe(false);
    expect(fixture.contents.send).toHaveBeenCalledWith(
      MAIN_CONFIRMATION_DISMISSED_CHANNEL,
      requestId,
    );
  });

  it('fails closed when owner changes or window is unavailable or boundary is pending', async () => {
    expect(await confirmInWindow(null, { message: 'Missing window' })).toBe(false);
    const fixture = createWindowFixture({ id: 88 });
    state.boundaryPending = true;
    expect(await confirmInWindow(fixture.win, { message: 'During boundary' })).toBe(false);
    expect(fixture.contents.send).not.toHaveBeenCalled();

    state.boundaryPending = false;
    const pending = confirmInWindow(fixture.win, { message: 'Owner changes mid-flight' });
    const requestId = fixture.lastRequest()!.requestId;
    state.ownerKey = 'cloud:user-2:2';
    expect(answer(88, requestId, 'confirm')).toBe(true);
    expect(await pending).toBe(false);
  });
});
