import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

import {
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
} from '../../shared/secondaryWindow.js';
import {
  parseClaimRightSidebarSessionId,
  parseRightSidebarHandoffPayload,
  SecondaryWindowRightSidebarCoordinator,
} from '../secondaryWindowRightSidebarHandoff.js';

interface FakeWindow {
  win: BrowserWindow;
  emitClosed: () => void;
}

function fakeWindow(id: number): FakeWindow {
  let destroyed = false;
  const closedListeners: Array<() => void> = [];
  const win = {
    id,
    isDestroyed: () => destroyed,
    once: (event: string, listener: () => void) => {
      if (event === 'closed') closedListeners.push(listener);
    },
  } as unknown as BrowserWindow;
  return {
    win,
    emitClosed: () => {
      destroyed = true;
      for (const listener of [...closedListeners]) listener();
    },
  };
}

describe('SecondaryWindowRightSidebarCoordinator', () => {
  it('keeps the detached host open until it returns its snapshot, then buffers it until claim', () => {
    const mainWin = fakeWindow(1);
    const detached = fakeWindow(4);
    const otherSecondary = fakeWindow(2);
    const targetWin = fakeWindow(3);
    const sends: Array<{ win: BrowserWindow; channel: string; payload: unknown }> = [];
    const closeDetachedSidebarForSession = vi.fn(() => true);
    const getDetachedSidebarForSession = vi.fn((sid: string) => sid === 'session-a' ? detached.win : null);

    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, otherSecondary.win, targetWin.win],
      sendToWindow: (win, channel, payload) => sends.push({ win, channel, payload }),
      getDetachedSidebarForSession,
      closeDetachedSidebarForSession,
    });

    coordinator.onSecondaryWindowOpened(targetWin.win, 'session-a');

    expect(closeDetachedSidebarForSession).not.toHaveBeenCalled();
    expect(sends).toEqual([
      {
        win: detached.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'session-a', targetWindowId: 3 },
      },
      {
        win: mainWin.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'session-a', targetWindowId: 3 },
      },
      {
        win: otherSecondary.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'session-a', targetWindowId: 3 },
      },
    ]);

    const snapshot = {
      sessionId: 'session-a',
      tabs: [{ id: 'tab-1', kind: 'web-browser', state: { url: 'https://example.com' } }],
      activeTabId: 'tab-1',
      persistable: false as const,
    };
    const handoff = { targetWindowId: 3, sessionId: 'session-a', reveal: true, snapshot };
    expect(coordinator.receiveHandoffFromWindow(mainWin.win, handoff)).toBe(false);
    expect(coordinator.receiveHandoffFromWindow(detached.win, handoff)).toBe(true);
    expect(closeDetachedSidebarForSession).toHaveBeenCalledExactlyOnceWith('session-a');
    expect(coordinator.receiveHandoffFromWindow(detached.win, handoff)).toBe(false);

    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'session-a')).toEqual({
      reveal: true,
      snapshot,
    });
    expect(sends).toHaveLength(3);

    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'session-b')).toEqual({
      reveal: false,
      snapshot: null,
    });
    expect(sends).toHaveLength(3);
  });

  it('yields on canonical sessionId for indirect routes (Worker -> Lead / /bots/:id) and relays late handoffs', () => {
    const mainWin = fakeWindow(10);
    const detached = fakeWindow(30);
    const targetWin = fakeWindow(20);
    const sends: Array<{ win: BrowserWindow; channel: string; payload: unknown }> = [];
    const closeDetachedSidebarForSession = vi.fn(() => true);

    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, targetWin.win],
      sendToWindow: (win, channel, payload) => sends.push({ win, channel, payload }),
      getDetachedSidebarForSession: (sid) => sid === 'bot-session-1' ? detached.win : null,
      closeDetachedSidebarForSession,
    });

    coordinator.onSecondaryWindowOpened(targetWin.win, '/bots/mate');
    expect(sends).toHaveLength(0);

    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'bot-session-1')).toEqual({
      reveal: false,
      snapshot: null,
    });
    expect(closeDetachedSidebarForSession).not.toHaveBeenCalled();
    expect(sends).toEqual([
      {
        win: detached.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'bot-session-1', targetWindowId: 20 },
      },
      {
        win: mainWin.win,
        channel: SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
        payload: { sessionId: 'bot-session-1', targetWindowId: 20 },
      },
    ]);

    const lateSnapshot = {
      sessionId: 'bot-session-1',
      tabs: [{ id: 'tab-2', kind: 'terminal', state: {} }],
      activeTabId: 'tab-2',
      persistable: false as const,
    };
    expect(
      coordinator.receiveHandoffFromWindow(detached.win, {
        targetWindowId: 20,
        sessionId: 'bot-session-1',
        reveal: true,
        snapshot: lateSnapshot,
      }),
    ).toBe(true);
    expect(closeDetachedSidebarForSession).toHaveBeenCalledExactlyOnceWith('bot-session-1');
    expect(sends.at(-1)).toEqual({
      win: targetWin.win,
      channel: SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
      payload: {
        targetWindowId: 20,
        sessionId: 'bot-session-1',
        reveal: true,
        snapshot: lateSnapshot,
      },
    });

    expect(
      coordinator.receiveHandoffFromWindow(mainWin.win, {
        targetWindowId: 20,
        sessionId: 'unrelated-session',
        reveal: true,
        snapshot: null,
      }),
    ).toBe(false);
    expect(
      coordinator.receiveHandoffFromWindow(targetWin.win, {
        targetWindowId: 20,
        sessionId: 'bot-session-1',
        reveal: true,
        snapshot: null,
      }),
    ).toBe(false);
  });

  it('does not arm or yield for blank /cc-agent/new targets', () => {
    const mainWin = fakeWindow(1);
    const targetWin = fakeWindow(2);
    const sends: unknown[] = [];

    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, targetWin.win],
      sendToWindow: (_win, channel, payload) => sends.push({ channel, payload }),
    });

    coordinator.onSecondaryWindowOpened(targetWin.win, '/cc-agent/new?workingDir=%2Ftmp');
    expect(sends).toHaveLength(0);
    expect(coordinator.claimForSecondaryWindow(targetWin.win, 'new-session-1')).toEqual({
      reveal: false,
      snapshot: null,
    });
    expect(sends).toHaveLength(0);
  });
});

describe('secondary window right-sidebar IPC payload validation', () => {
  it('validates sessionId and rejects malformed or mismatched handoff payloads with INVALID_PARAMS', () => {
    expect(parseClaimRightSidebarSessionId('  session-1  ')).toBe('session-1');
    expect(() => parseClaimRightSidebarSessionId('')).toThrow(/INVALID_PARAMS/);
    expect(() => parseClaimRightSidebarSessionId('a'.repeat(129))).toThrow(/INVALID_PARAMS/);

    expect(
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'file-browser', state: { path: '/a' } }],
          activeTabId: 't1',
          persistable: false,
        },
      }),
    ).toMatchObject({
      targetWindowId: 5,
      sessionId: 's1',
      reveal: true,
      snapshot: { sessionId: 's1', activeTabId: 't1', persistable: false },
    });

    expect(() =>
      parseRightSidebarHandoffPayload({ targetWindowId: 0, sessionId: 's1', reveal: true }),
    ).toThrow(/INVALID_PARAMS/);
    expect(() =>
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: { sessionId: 's2', tabs: [], activeTabId: null, persistable: false },
      }),
    ).toThrow(/INVALID_PARAMS/);
    expect(() =>
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: { sessionId: 's1', tabs: [], activeTabId: null, persistable: true },
      }),
    ).toThrow(/INVALID_PARAMS/);

    const validPreview = {
      sessionId: 's1',
      instanceId: 'sim',
      resourceViewId: 'studio',
      scope: 'task' as const,
      resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      fileOpenerAuth: {
        filePath: '/repo/docs/spec.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:v1',
        prefRevision: 0,
        prefEpoch: 'epoch-1',
      },
    };
    expect(
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: null,
        pluginFilePreviews: [validPreview],
      }),
    ).toMatchObject({
      targetWindowId: 5,
      sessionId: 's1',
      reveal: true,
      snapshot: null,
      pluginFilePreviews: [validPreview],
    });

    expect(() =>
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: null,
        pluginFilePreviews: [{ ...validPreview, scope: 'global', sessionId: null }],
      }),
    ).toThrow(/INVALID_PARAMS/);

    expect(() =>
      parseRightSidebarHandoffPayload({
        targetWindowId: 5,
        sessionId: 's1',
        reveal: true,
        snapshot: null,
        pluginFilePreviews: [{ ...validPreview, sessionId: 's2' }],
      }),
    ).toThrow(/INVALID_PARAMS/);

    const mainWin = fakeWindow(10);
    const targetWin = fakeWindow(20);
    const sends: Array<{ win: BrowserWindow; channel: string; payload: unknown }> = [];
    const coordinator = new SecondaryWindowRightSidebarCoordinator({
      getLiveAppContentWindows: () => [mainWin.win, targetWin.win],
      sendToWindow: (win, channel, payload) => sends.push({ win, channel, payload }),
    });
    coordinator.onSecondaryWindowOpened(targetWin.win, 's1');
    expect(
      coordinator.receiveHandoffFromWindow(mainWin.win, {
        targetWindowId: 20,
        sessionId: 's1',
        reveal: true,
        snapshot: null,
        pluginFilePreviews: [validPreview],
      }),
    ).toBe(true);
    expect(coordinator.claimForSecondaryWindow(targetWin.win, 's1')).toEqual({
      reveal: true,
      snapshot: null,
      pluginFilePreviews: [validPreview],
    });
  });
});
