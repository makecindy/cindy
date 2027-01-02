import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const ipcMainHandlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
  return {
    BrowserWindow: { fromWebContents: vi.fn() },
    WebContentsView: class {
      setBounds() {}
      setVisible() {}
    },
    ipcMain: {
      handle: vi.fn((channel: string, fn: (e: unknown, ...args: unknown[]) => unknown) => {
        ipcMainHandlers.set(channel, fn);
      }),
      on: vi.fn(),
      __handlers: ipcMainHandlers,
    },
  };
});
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));
vi.mock('../../deepLink.js', () => ({
  focusMainWindow: vi.fn(),
  sendWindowDeepLink: vi.fn(() => true),
}));

import { BrowserWindow, ipcMain, type WebContents } from 'electron';

import { beginAppSessionBoundary, getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { focusMainWindow, sendWindowDeepLink } from '../../deepLink.js';
import {
  _resetRsbNativePopupSurfacesForTests,
  attributeRsbNativePopupSurface,
  createRsbNativePopupSurface,
  registerRsbNativePopupSurfaceIpc,
} from '../../rsb-browser-bridge/native-popup-surfaces.js';
import { TabRegistry } from '../../rsb-browser-bridge/registry.js';
import { RSB_NATIVE_POPUP_CLAIM_CHANNEL, RSB_NATIVE_POPUP_CLOSE_CHANNEL } from '../../../shared/rsbNativePopup.js';
import {
  SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL,
  SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL,
  SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL,
  SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL,
} from '../../../shared/sidebarTabWindow.js';
import { registerSidebarTabWindowIpc } from '../ipc.js';
import type { SidebarTabWindowsController } from '../controller.js';

function call(fn: (e: unknown, ...args: unknown[]) => unknown, event: unknown, ...args: unknown[]) {
  return Promise.resolve().then(() => fn(event, ...args));
}

function handlers() {
  return (
    ipcMain as unknown as {
      __handlers: Map<string, (e: unknown, ...args: unknown[]) => unknown>;
    }
  ).__handlers;
}

function makeController() {
  return {
    getState: vi.fn(() => ({})),
    open: vi.fn(() => true),
    focus: vi.fn(),
    closeForTab: vi.fn(),
    mergeBack: vi.fn(),
    getAssignment: vi.fn(() => null),
    markRendererReady: vi.fn(),
    markPresentationReady: vi.fn(),
    markTeardownDone: vi.fn(),
    slotForSender: vi.fn<(sender: unknown) => { assignment: { tabs: { tabId: string }[] } } | null>(
      () => null,
    ),
    slotOwnsTab: (slot: { assignment: { tabs: { tabId: string }[] } }, tabId: string) =>
      slot.assignment.tabs.some((tab) => tab.tabId === tabId),
    adoptTab: vi.fn(),
    returnGlobalTab: vi.fn(() => true),
  };
}

const mainSender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false });
const otherSender = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false });
const validRequest = {
  tabId: 'tab-a',
  sessionId: 's1',
  context: { workdir: '/repo', remoteHostId: null, deviceLinkDeviceId: null },
};

beforeEach(() => {
  handlers().clear();
});

afterEach(() => {
  _resetRsbNativePopupSurfacesForTests();
  vi.mocked(BrowserWindow.fromWebContents).mockReset();
});

function createPopup(owner = mainSender) {
  const popup = Object.assign(new EventEmitter(), {
    id: 3,
    isDestroyed: vi.fn(() => false),
    close: vi.fn(() => {
      popup.isDestroyed.mockReturnValue(true);
      popup.emit('destroyed');
    }),
  });
  const window = {
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  };
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as unknown as BrowserWindow);
  const registry = new TabRegistry({
    lookupWebContents: () => popup as unknown as WebContents,
    logger: { info: vi.fn(), warn: vi.fn() },
  });
  registerRsbNativePopupSurfaceIpc(registry);
  const surfaceId = createRsbNativePopupSurface(owner as unknown as WebContents, popup as unknown as WebContents)!;
  return {
    popup,
    window,
    attribute: (tabId = 'opener') => attributeRsbNativePopupSurface(surfaceId, { tabId }),
    claim: () => call(handlers().get(RSB_NATIVE_POPUP_CLAIM_CHANNEL)!, { sender: owner }, {
      surfaceId, tabId: 'popup', sessionId: 's1',
    }),
    close: () => call(handlers().get(RSB_NATIVE_POPUP_CLOSE_CHANNEL)!, { sender: owner }, { surfaceId }),
  };
}

function register(controller: ReturnType<typeof makeController>) {
  registerSidebarTabWindowIpc({
    controller: controller as unknown as SidebarTabWindowsController,
    getMainWindow: () =>
      ({ isDestroyed: () => false, webContents: mainSender }) as unknown as BrowserWindow,
  });
}

describe('sidebar-tab-window IPC', () => {
  it.each(['opener', 'popup'])('blocks detaching the %s while its native popup is active', async (tabId) => {
    const controller = makeController();
    register(controller);
    const { popup, window, attribute, claim, close } = createPopup();
    attribute();
    await claim();
    const open = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN)!;
    const detach = () => call(open, { sender: mainSender }, { ...validRequest, tabId });

    await expect(detach()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: '[PRECONDITION_FAILED] active browser popup must be completed or closed first',
    });
    expect(controller.open).not.toHaveBeenCalled();
    expect(window.contentView.removeChildView).not.toHaveBeenCalled();
    expect(popup.close).not.toHaveBeenCalled();
    await close();
    await expect(detach()).resolves.toBeUndefined();
    expect(controller.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tabId }));
  });

  it('allows an unrelated tab in the same session when the popup and opener are known', async () => {
    const controller = makeController();
    register(controller);
    const { popup, attribute, claim } = createPopup();
    attribute();
    await claim();
    await call(handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN)!, { sender: mainSender }, validRequest);
    expect(controller.open).toHaveBeenCalledOnce();
    expect(popup.close).not.toHaveBeenCalled();
  });

  it.each(['unclaimed', 'unattributed'])('allows a global plugin but blocks possible browser detaches while a popup is %s', async (state) => {
    const controller = makeController();
    register(controller);
    const { attribute, claim, popup } = createPopup();
    if (state === 'unclaimed') attribute();
    else await claim();
    const open = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN)!;
    const detach = (request: unknown) => call(open, { sender: mainSender }, request);

    for (const browserRequest of [
      validRequest,
      { ...validRequest, sessionId: null },
      { ...validRequest, tabId: 'g_browser' },
      {
        ...validRequest, tabId: 'g_browser', sessionId: null,
        handoff: { sessionId: 's1', tabs: [], activeTabId: null, persistable: false },
      },
    ]) {
      await expect(detach(browserRequest)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    }
    expect(controller.open).not.toHaveBeenCalled();

    const pluginRequest = { tabId: 'g_plugin', sessionId: null, context: { workdir: null, remoteHostId: null }, handoff: null };
    await expect(detach(pluginRequest)).resolves.toBeUndefined();
    expect(controller.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(pluginRequest));
    expect(popup.close).not.toHaveBeenCalled();
  });

  it('blocks an exact opener match even for a global tab request', async () => {
    const controller = makeController();
    register(controller);
    const { attribute } = createPopup();
    attribute('g_opener');
    const open = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN)!;

    await expect(call(open, { sender: mainSender }, { ...validRequest, tabId: 'g_opener', sessionId: null }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(controller.open).not.toHaveBeenCalled();
  });

  it('allows detaching while a popup in another window is awaiting attribution', async () => {
    const controller = makeController();
    register(controller);
    const { popup } = createPopup(otherSender);
    await call(handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN)!, { sender: mainSender }, validRequest);
    expect(controller.open).toHaveBeenCalledOnce();
    expect(popup.close).not.toHaveBeenCalled();
  });

  it('routes an assigned group topic to its main-window conversation or task, not an arbitrary renderer route', async () => {
    const controller = makeController();
    controller.getState.mockReturnValue({
      'tab-topic': { windowId: 'window-a', sessionId: 'bot-group:group-a', topicKey: 'group-thread:group-a:root-a', open: true },
    });
    controller.slotForSender.mockImplementation(sender => sender === otherSender
      ? { assignment: { tabs: [{ tabId: 'tab-topic' }] } }
      : null);
    register(controller);
    const navigate = handlers().get(SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL)!;
    const messageTarget = { type: 'message', messageId: 'message-a', groupId: 'not-the-assigned-group' };
    await expect(call(navigate, { sender: mainSender }, 'tab-topic', messageTarget)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(call(navigate, { sender: otherSender }, 'tab-topic', { type: 'url', url: '/settings' })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(call(navigate, { sender: otherSender }, 'tab-topic', messageTarget)).resolves.toBe(true);
    expect(sendWindowDeepLink).toHaveBeenLastCalledWith(expect.objectContaining({ webContents: mainSender }), {
      type: 'chat-message', groupId: 'group-a', messageId: 'message-a',
    });
    await call(navigate, { sender: otherSender }, 'tab-topic', { type: 'session', sessionId: 'task-a', deviceId: 'device-a' });
    expect(sendWindowDeepLink).toHaveBeenLastCalledWith(expect.objectContaining({ webContents: mainSender }), {
      type: 'session', id: 'task-a', deviceId: 'device-a',
    });
    expect(focusMainWindow).toHaveBeenCalledTimes(2);
    const plugin = { type: 'plugin', pluginId: 'c' + 'f'.repeat(24) };
    await expect(call(navigate, { sender: otherSender }, 'tab-topic', { ...plugin, pluginId: 'local:dev' })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(call(navigate, { sender: mainSender }, 'tab-topic', plugin)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(call(navigate, { sender: otherSender }, 'tab-topic', plugin)).resolves.toBe(true);
    expect(sendWindowDeepLink).toHaveBeenLastCalledWith(expect.objectContaining({ webContents: mainSender }), plugin);
    expect(focusMainWindow).toHaveBeenCalledTimes(3);
  });
  it('limits detached group sidebar plugin navigation to its active sender', async () => {
    const controller = makeController();
    registerSidebarTabWindowIpc({
      controller: controller as unknown as SidebarTabWindowsController,
      getMainWindow: () => ({ isDestroyed: () => false, webContents: mainSender }) as unknown as BrowserWindow,
      isGroupSidebar: sender => sender.id === otherSender.id,
    });
    const navigate = handlers().get(SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL)!;
    const plugin = { type: 'plugin', pluginId: 'c' + '2'.repeat(24) };
    await expect(call(navigate, { sender: otherSender }, 'tab-b', plugin)).resolves.toBe(true);
    await expect(call(navigate, { sender: mainSender }, 'tab-b', plugin)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(call(navigate, { sender: otherSender }, 'tab-b', { type: 'session', sessionId: 'other' })).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('only accepts complete Subagent focus pairs from the active main window', async () => {
    const controller = makeController();
    register(controller);
    const focus = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_FOCUS)!;
    const pair = { selectedRunId: 'child', selectedProvider: 'acp' };
    const send = (statePatch: unknown, sender = mainSender) => call(focus, { sender }, 'tab-a', { statePatch });
    for (const patch of [
      { selectedProvider: 'acp' }, { selectedRunId: 'child' },
      { ...pair, selectedRunId: ' ' }, { ...pair, selectedRunId: 'a'.repeat(513) },
      { ...pair, selectedProvider: 'unknown' }, { ...pair, filter: 'mine' },
    ]) await expect(send(patch)).rejects.toThrow(/INVALID_PARAMS/);
    await expect(send(pair, otherSender)).rejects.toThrow(/PERMISSION_DENIED/);
    const finish = beginAppSessionBoundary();
    try {
      await send(pair);
      expect(controller.focus).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    await send(pair);
    expect(controller.focus).toHaveBeenCalledExactlyOnceWith('tab-a', { userInitiated: true, statePatch: pair });
  });

  it('validates optional focus intent and preserves legacy foreground requests', async () => {
    const controller = makeController();
    register(controller);
    const focus = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_FOCUS)!;
    await call(focus, { sender: mainSender }, 'tab-a');
    expect(controller.focus).toHaveBeenLastCalledWith('tab-a', { userInitiated: true });
    await call(focus, { sender: mainSender }, 'tab-a', { userInitiated: false });
    expect(controller.focus).toHaveBeenLastCalledWith('tab-a', { userInitiated: false });
    await call(focus, { sender: mainSender }, 'tab-a', {
      userInitiated: true,
      statePatch: { focusMessageId: 'm1', focusNonce: 7 },
    });
    expect(controller.focus).toHaveBeenLastCalledWith('tab-a', {
      userInitiated: true,
      statePatch: { focusMessageId: 'm1', focusNonce: 7 },
    });
    await expect(call(focus, { sender: mainSender }, 'tab-a', { userInitiated: 'false' })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(call(focus, { sender: mainSender }, 'tab-a', { statePatch: 'bad' })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(call(focus, { sender: mainSender }, 'tab-a', { statePatch: ['a'] })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(call(focus, { sender: mainSender }, 'tab-a', { statePatch: { url: 'https://evil.example' } })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(call(focus, { sender: mainSender }, 'tab-a', { statePatch: { filter: 'invalid' } })).rejects.toThrow(/INVALID_PARAMS/);
    expect(controller.focus).toHaveBeenCalledTimes(3);
  });
  it('authenticates preview navigation and returns the controller delivery result', async () => {
    const controller = makeController();
    controller.focus.mockReturnValue(true);
    register(controller);
    const focus = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_FOCUS)!;
    const ownerStamp = getActiveDataOwnerPushStamp();
    const valid = {
      sessionId: 's1', url: 'http://localhost:8792/wall',
      pluginPreview: { instanceId: '_root__taptap-play', ownerStamp, slot: 'studio', reload: true },
    };
    const send = (navigation: typeof valid) => call(focus, { sender: mainSender }, 'tab-a', {
      userInitiated: true, statePatch: { pluginPreviewNavigation: navigation },
    });
    await expect(send({ ...valid, pluginPreview: {
      ...valid.pluginPreview, ownerStamp: { ...ownerStamp, ownerGeneration: ownerStamp.ownerGeneration + 1 },
    } })).resolves.toBe(false);
    await expect(send({ ...valid, url: 'file:///tmp/test.html' })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(send(valid)).resolves.toBe(true);
    expect(controller.focus).toHaveBeenCalledExactlyOnceWith('tab-a', {
      userInitiated: false, statePatch: { pluginPreviewNavigation: valid },
    });
    controller.focus.mockReturnValue(false);
    await expect(send(valid)).resolves.toBe(false);
  });
  it('only the main window may pop a tab out, and the payload must be well-formed', async () => {
    const controller = makeController();
    register(controller);
    const open = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_OPEN)!;

    await expect(call(open, { sender: otherSender }, validRequest)).rejects.toThrow(
      /PERMISSION_DENIED/,
    );
    await expect(
      call(open, { sender: mainSender }, { ...validRequest, tabId: '' }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      call(
        open,
        { sender: mainSender },
        { ...validRequest, context: { subagentsAvailable: 'yes' } },
      ),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      call(
        open,
        { sender: mainSender },
        {
          ...validRequest,
          handoff: { sessionId: 's1', tabs: [], activeTabId: null, persistable: true },
        },
      ),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      call(open, { sender: mainSender }, { ...validRequest, position: { x: 'left', y: 2 } }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(controller.open).not.toHaveBeenCalled();

    await call(open, { sender: mainSender }, { ...validRequest, position: { x: 640, y: 480 } });
    expect(controller.open).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabId: 'tab-a', position: { x: 640, y: 480 } }),
    );

    await call(
      open,
      { sender: mainSender },
      {
        ...validRequest,
        handoff: {
          sessionId: 's1',
          tabs: [{ id: 'tab-a', kind: 'web-browser', state: { url: 'https://x' } }],
          activeTabId: 'tab-a',
          persistable: false,
        },
      },
    );
    expect(controller.open).toHaveBeenCalledWith({
      tabId: 'tab-a',
      sessionId: 's1',
      context: { workdir: '/repo', remoteHostId: null, deviceLinkDeviceId: null },
      handoff: {
        sessionId: 's1',
        tabs: [{ id: 'tab-a', kind: 'web-browser', state: { url: 'https://x' } }],
        activeTabId: 'tab-a',
        persistable: false,
      },
    });

    controller.open.mockReturnValueOnce(false);
    await expect(call(open, { sender: mainSender }, validRequest)).rejects.toThrow(/INTERNAL/);
  });

  it('lets the main window or the owning tab window close a window for a closed tab, nobody else', async () => {
    const controller = makeController();
    controller.slotForSender.mockImplementation((sender: unknown) =>
      sender === otherSender ? { assignment: { tabs: [{ tabId: 'tab-a' }] } } : null,
    );
    register(controller);
    const close = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_CLOSE_FOR_TAB)!;

    await call(close, { sender: mainSender }, 'tab-a');
    await call(close, { sender: otherSender }, 'tab-a');
    expect(controller.closeForTab).toHaveBeenCalledTimes(2);
    await expect(call(close, { sender: otherSender }, 'tab-b')).rejects.toThrow(
      /PERMISSION_DENIED/,
    );
    await expect(call(close, { sender: { id: 3 } }, 'tab-a')).rejects.toThrow(/PERMISSION_DENIED/);
    expect(controller.closeForTab).toHaveBeenCalledTimes(2);
  });

  it('lets only the main window hand a global tab back from a window', async () => {
    const controller = makeController();
    register(controller);
    const back = handlers().get(MAKER_INVOKE.SIDEBAR_TAB_WINDOW_RETURN_TAB)!;
    await expect(call(back, { sender: otherSender }, 'g_plugin')).rejects.toThrow(
      /PERMISSION_DENIED/,
    );
    expect(controller.returnGlobalTab).not.toHaveBeenCalled();
    await expect(call(back, { sender: mainSender }, '')).rejects.toThrow(/INVALID_PARAMS/);
    await call(back, { sender: mainSender }, 'g_plugin');
    expect(controller.returnGlobalTab).toHaveBeenCalledWith('g_plugin');
  });

  it('accepts merge-back only from the owning tab window and validates the snapshot', async () => {
    const controller = makeController();
    controller.slotForSender.mockImplementation((sender: unknown) =>
      sender === otherSender ? { assignment: { tabs: [{ tabId: 'tab-a' }] } } : null,
    );
    register(controller);
    const merge = handlers().get(SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL)!;

    await call(merge, { sender: mainSender }, { tabId: 'tab-a', snapshot: null });
    await call(merge, { sender: otherSender }, { tabId: 'tab-b', snapshot: null });
    expect(controller.mergeBack).not.toHaveBeenCalled();
    await expect(
      call(merge, { sender: otherSender }, { tabId: 'tab-a', snapshot: { sessionId: 's1' } }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await call(
      merge,
      { sender: otherSender },
      {
        tabId: 'tab-a',
        snapshot: {
          sessionId: 's1',
          tab: { id: 'tab-a', kind: 'terminal', state: { created: true } },
        },
      },
    );
    expect(controller.mergeBack).toHaveBeenCalledWith(otherSender, 'tab-a', {
      sessionId: 's1',
      tab: { id: 'tab-a', kind: 'terminal', state: { created: true } },
    });

    const adopt = handlers().get(SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL)!;
    await call(adopt, { sender: mainSender }, { tabId: 'tab-n', sessionId: 's1' });
    expect(controller.adoptTab).not.toHaveBeenCalled();
    await call(adopt, { sender: otherSender }, { tabId: 'tab-n', sessionId: null });
    expect(controller.adoptTab).toHaveBeenCalledWith(otherSender, 'tab-n', null, null);
    await call(
      adopt,
      { sender: otherSender },
      { tabId: 'tab-topic', sessionId: 'bot-group:g1', topicKey: 'group-thread:g1:root-1' },
    );
    expect(controller.adoptTab).toHaveBeenLastCalledWith(
      otherSender,
      'tab-topic',
      'bot-group:g1',
      null,
      'group-thread:g1:root-1',
    );

    const teardownDone = handlers().get(SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL)!;
    await call(teardownDone, { sender: otherSender });
    expect(controller.markTeardownDone).toHaveBeenCalledWith(otherSender);
  });
});
