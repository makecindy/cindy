// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeNotificationInstance {
  options: { title?: string; body?: string; silent?: boolean };
  showCount: number;
  closeCount: number;
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  on(event: string, listener: (...args: unknown[]) => void): FakeNotificationInstance;
  once(event: string, listener: (...args: unknown[]) => void): FakeNotificationInstance;
  prependListener(event: string, listener: (...args: unknown[]) => void): FakeNotificationInstance;
  removeListener(event: string, listener: (...args: unknown[]) => void): FakeNotificationInstance;
  emit(event: string, ...args: unknown[]): void;
  show(): void;
  close(): void;
}

const state = vi.hoisted(() => {
  class FakeNotification implements FakeNotificationInstance {
    static isSupported = () => true;
    options: { title?: string; body?: string; silent?: boolean };
    showCount = 0;
    closeCount = 0;
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(options: { title?: string; body?: string; silent?: boolean }) {
      this.options = options;
      state.instances.push(this);
    }
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }
    once(event: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        this.removeListener(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }
    prependListener(event: string, listener: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      list.unshift(listener);
      this.listeners.set(event, list);
      return this;
    }
    removeListener(event: string, listener: (...args: unknown[]) => void) {
      const list = this.listeners.get(event);
      if (!list) return this;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    }
    show() {
      this.showCount += 1;
    }
    close() {
      this.closeCount += 1;
    }
  }
  return {
    FakeNotification,
    instances: [] as FakeNotificationInstance[],
    handlers: new Map<string, (event: unknown, payload: unknown) => Promise<void> | void>(),
    appFocus: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: { isPackaged: true, focus: state.appFocus },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<void> | void) => {
      state.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      state.handlers.delete(channel);
    },
  },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
  Notification: state.FakeNotification,
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer: () => ({ isEmpty: () => true }),
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../appBadgeService', () => ({
  markSessionNeedsAttention: vi.fn(),
}));

vi.mock('../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../localDb/sessionFlagRegistry', () => ({
  isSessionNotificationsMutedSync: () => false,
}));

vi.mock('../device-link', () => ({
  sendMobileSessionNotify: vi.fn(() => true),
  getMobileNotifyGeneration: vi.fn(() => 7),
}));

vi.mock('../localDb/sessionNotificationPreview', () => ({
  readSessionNotificationPreview: vi.fn(async () => ({})),
}));

vi.mock('../localDb/sessionActiveTurn', () => ({
  drainSessionActiveTurnWrites: vi.fn(async () => undefined),
  getSessionNotificationTurnSignal: vi.fn(() => undefined),
  getSilentContinuationTiming: vi.fn(),
  markSessionSilentContinuationStarted: vi.fn(),
  forgetSilentContinuationProjection: vi.fn(),
  noteSilentContinuationSettled: vi.fn(),
}));

vi.mock('../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'account-a:1' }),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));

vi.mock('../messagePersistBroadcaster.desktop', () => ({
  drainPersistQueue: vi.fn(async () => undefined),
}));

vi.mock('../agent-island/companionIdentity', () => ({
  companionAvatarThumbnail: vi.fn(async () => undefined),
}));

vi.mock('@/hooks/useNotificationSettings', () => ({
  getNotificationsEnabled: () => true,
}));

vi.mock('@/hooks/useFeishuNotificationSettings', () => ({
  getFeishuNotificationsEnabled: () => false,
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => 1,
  isDataOwnerGenerationCurrent: () => true,
}));

vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  getRemoteSessionActivity: () => undefined,
  subscribeRemoteSessionActivity: () => () => {},
}));

vi.mock('@/lib/localSessionReadFlight', () => ({
  readLocalSessionInFlight: vi.fn(async () => null),
}));

import * as service from '../notificationService';
import { markSessionNeedsAttention } from '../appBadgeService';
import { sendMobileSessionNotify } from '../device-link';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop';
import { forgetInputHandoffNotice, notifyInputHandoffOnce } from '../im/shared/inputHandoffChannelNotice';
import * as deepLink from '../deepLink';
import * as secondary from '../secondaryWindowRegistry';
import * as renderer from '../../renderer/lib/sessionEventNotification';

type WindowOptions = {
  visible?: boolean;
  minimized?: boolean;
  focused?: boolean;
};

type WindowEventLog = {
  show: number;
  restore: number;
  focus: number;
  moveTop: number;
  setAlwaysOnTop: number;
  sends: Array<[string, unknown]>;
  webContentsSends: number;
};

function makeWindow(url: string, options: WindowOptions = {}) {
  const log: WindowEventLog = {
    show: 0,
    restore: 0,
    focus: 0,
    moveTop: 0,
    setAlwaysOnTop: 0,
    sends: [],
    webContentsSends: 0,
  };
  let visible = options.visible ?? true;
  let minimized = options.minimized ?? false;
  let focused = options.focused ?? false;
  let destroyed = false;
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const addListener = (event: string, listener: (...args: unknown[]) => void, once: boolean) => {
    const wrapped = (...args: unknown[]) => {
      if (once) removeListener(event, wrapped);
      listener(...args);
    };
    const list = listeners.get(event) ?? [];
    list.push(wrapped);
    listeners.set(event, list);
  };
  const removeListener = (event: string, listener: (...args: unknown[]) => void) => {
    const list = listeners.get(event);
    if (!list) return;
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  };
  const win = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    isMaximized: () => false,
    show: () => {
      visible = true;
      log.show += 1;
    },
    restore: () => {
      minimized = false;
      log.restore += 1;
    },
    focus: () => {
      focused = true;
      log.focus += 1;
    },
    moveTop: () => {
      log.moveTop += 1;
    },
    setAlwaysOnTop: () => {
      log.setAlwaysOnTop += 1;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      addListener(event, listener, false);
      return win;
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      addListener(event, listener, true);
      return win;
    },
    removeListener,
    emit: (event: string, ...args: unknown[]) => {
      if (event === 'closed') {
        destroyed = true;
        visible = false;
        focused = false;
      }
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
    close: () => {
      win.emit('closed');
    },
    webContents: {
      getURL: () => url,
      isLoading: () => false,
      isDestroyed: () => destroyed,
      send: (channel: string, payload: unknown) => {
        log.webContentsSends += 1;
        log.sends.push([channel, payload]);
      },
      on: (event: string, listener: (...args: unknown[]) => void) => addListener(`wc:${event}`, listener, false),
      once: (event: string, listener: (...args: unknown[]) => void) => addListener(`wc:${event}`, listener, true),
      get id() {
        return 1;
      },
    },
    __log: log,
  };
  return win;
}

type FakeWindow = ReturnType<typeof makeWindow>;
const createdWindows: FakeWindow[] = [];
let testSeq = 0;
const sid = (base: string) => `${base}-${testSeq}`;

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function freshWorld() {
  state.instances.length = 0;
  state.handlers.clear();
  state.appFocus.mockClear();
  return { service, deepLink, secondary, renderer };
}

function initService(
  mainWindow: FakeWindow,
  options: {
    feishuOwnerOpenId?: string | null;
    pendingInteractionAlert?: service.NotificationServiceDeps['pendingInteractionAlert'];
  } = {},
) {
  const sendText = vi.fn(async () => ({ messageId: 'm1' }));
  const sendMarkdownText = vi.fn(async () => ({ messageId: 'm2' }));
  service.initNotificationService({
    getWindow: () => mainWindow as never,
    ...(options.pendingInteractionAlert ? { pendingInteractionAlert: options.pendingInteractionAlert } : {}),
    feishuIm: {
      getOwnerOpenId: () => options.feishuOwnerOpenId ?? null,
      sendText,
      sendMarkdownText,
    } as never,
  });
  return { sendText, sendMarkdownText };
}

function installRendererBridge(rendererCalls: unknown[]) {
  const markAttention = vi.fn(async () => undefined);
  const showSessionEvent = vi.fn(async (payload: unknown) => {
    rendererCalls.push(payload);
    const handler = state.handlers.get('notification:show-session-event');
    if (!handler) throw new Error('notification handler not registered');
    await handler({ sender: { id: 1 } }, payload);
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    notificationMarkSessionAttention: markAttention,
    notificationShowSessionEvent: showSessionEvent,
  };
  return { markAttention, showSessionEvent };
}

function registerWindow(
  win: FakeWindow,
  target: { bootSession: string; bootDeviceId: string | null },
) {
  createdWindows.push(win);
  secondary.registerSecondaryAppWindow(win as never, target);
}

describe('detached window task notifications', () => {
  beforeEach(() => {
    testSeq += 1;
    vi.restoreAllMocks();
    vi.mocked(sendMobileSessionNotify).mockClear();
    vi.mocked(drainPersistQueue).mockImplementation(async () => undefined);
    state.instances.length = 0;
    state.handlers.clear();
    state.appFocus.mockClear();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  afterEach(() => {
    for (const win of createdWindows) {
      if (!win.isDestroyed()) win.close();
      secondary.unregisterSecondaryAppWindow(win as never);
    }
    createdWindows.length = 0;
    deepLink.setDeepLinkMainWindow(null);
  });

  it('focuses the detached window for a local task and leaves the main window untouched', async () => {
    const { service: svc, deepLink: link, secondary: registry } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    expect(registry.findSecondaryWindowForSession({ sessionId })?.window).toBe(detached);
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      title: 'Detached Task',
      kind: 'done',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);

    state.instances[0]!.emit('click');

    expect(detached.isFocused()).toBe(true);
    expect(detached.__log.focus).toBe(1);
    expect(detached.__log.show).toBe(0);
    expect(detached.__log.sends).toEqual([]);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.moveTop).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('focuses the detached window for a remote device task and leaves the main window untouched', async () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}?device=remote-mac`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: 'remote-mac' });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      deviceId: 'remote-mac',
      title: 'Remote Task',
      kind: 'done',
    })).toBe(true);
    state.instances[0]!.emit('click');

    expect(detached.isFocused()).toBe(true);
    expect(detached.__log.focus).toBe(1);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('does not match a detached window showing the same session id on another device', async () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/other-task', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}?device=remote-mac`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: 'remote-mac' });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      title: 'Local Task',
      kind: 'done',
    })).toBe(true);
    state.instances[0]!.emit('click');

    expect(detached.__log.focus).toBe(0);
    expect(main.__log.focus).toBe(1);
    expect(main.__log.sends).toEqual([['deep-link:navigate', { type: 'session', id: sessionId }]]);
  });

  it('focuses and navigates a detached window that is not directly viewing the task', async () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/other-task', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/files/${sessionId}?device=remote-mac`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: 'remote-mac' });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      deviceId: 'remote-mac',
      messageClientId: 'reply-1',
      title: 'Files Task',
      kind: 'done',
    })).toBe(true);
    state.instances[0]!.emit('click');

    expect(detached.__log.focus).toBe(1);
    expect(detached.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, deviceId: 'remote-mac', messageClientId: 'reply-1' },
    ]]);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('focuses only the matching detached window when multiple windows are open', async () => {
    const { service: svc, deepLink: link } = freshWorld();
    const targetId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/other-task', { focused: false });
    const focusedOther = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: true });
    const target = makeWindow(`file:///app/index.html#/cc-agent/${targetId}`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(focusedOther, { bootSession: 'task-a', bootDeviceId: null });
    registerWindow(target, { bootSession: targetId, bootDeviceId: null });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId: targetId,
      title: 'Target Task',
      kind: 'needs-reply',
    })).toBe(true);
    state.instances[0]!.emit('click');

    expect(target.__log.focus).toBe(1);
    expect(focusedOther.__log.focus).toBe(0);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('prefers the focused duplicate detached window when several windows share the task', async () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/other-task', { focused: false });
    const first = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    const second = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(first, { bootSession: sessionId, bootDeviceId: null });
    registerWindow(second, { bootSession: sessionId, bootDeviceId: null });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      title: 'Shared Task',
      kind: 'done',
    })).toBe(true);
    first.focus();
    state.instances[0]!.emit('click');

    expect(first.isFocused()).toBe(true);
    expect(first.__log.focus).toBe(1);
    expect(second.__log.focus).toBe(0);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it.each([
    ['minimized', { focused: false, visible: true, minimized: true }],
    ['hidden', { focused: false, visible: false, minimized: false }],
  ] as const)('brings a %s detached window to the front on click', async (_name, options) => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/other-task', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, options);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      title: 'Hidden Task',
      kind: 'done',
    })).toBe(true);
    state.instances[0]!.emit('click');

    expect(detached.isFocused()).toBe(true);
    expect(detached.isVisible()).toBe(true);
    expect(detached.isMinimized()).toBe(false);
    expect(detached.__log.focus).toBe(1);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('falls back to the main window after the detached window closes', async () => {
    const { service: svc, deepLink: link, secondary: registry } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/other-task', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    initService(main);

    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      title: 'Closed Task',
      kind: 'done',
    })).toBe(true);
    detached.close();

    expect(registry.findSecondaryWindowForSession({ sessionId })).toBeNull();
    state.instances[0]!.emit('click');

    expect(detached.__log.focus).toBe(0);
    expect(main.__log.focus).toBe(1);
    expect(main.__log.sends).toEqual([['deep-link:navigate', { type: 'session', id: sessionId }]]);
  });

  it('suppresses done and needs-reply notifications while a focused detached window views the task', async () => {
    const { service: svc, deepLink: link, renderer: rendererModule } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    initService(main);
    const rendererCalls: unknown[] = [];
    const { showSessionEvent } = installRendererBridge(rendererCalls);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    await sendDoneAndNeedsReplyWith(rendererModule, sessionId);

    expect(detached.isFocused()).toBe(true);
    expect(showSessionEvent).toHaveBeenCalledTimes(2);
    expect(state.instances).toHaveLength(0);
  });

  it('still shows notifications when the focused detached window views another task', async () => {
    const { service: svc, deepLink: link, renderer: rendererModule } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: false });
    const detached = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: 'task-a', bootDeviceId: null });
    initService(main);
    installRendererBridge([]);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    await sendDoneAndNeedsReplyWith(rendererModule, sessionId);

    expect(state.instances).toHaveLength(2);
    expect(state.instances.map((item) => item.options.silent)).toEqual([false, false]);
    expect(state.instances.every((item) => item.showCount === 1)).toBe(true);
  });

  it.each([
    ['unfocused', { focused: false, visible: true, minimized: false }],
    ['minimized', { focused: true, visible: true, minimized: true }],
    ['hidden', { focused: true, visible: false, minimized: false }],
  ] as const)('still shows notifications when the detached window is %s', async (_name, options) => {
    const { service: svc, deepLink: link, renderer: rendererModule } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, options);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    initService(main);
    installRendererBridge([]);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    await sendDoneAndNeedsReplyWith(rendererModule, sessionId);

    expect(state.instances).toHaveLength(2);
    expect(state.instances.map((item) => item.options.silent)).toEqual([false, false]);
    expect(state.instances.every((item) => item.showCount === 1)).toBe(true);
  });

  it.each([
    ['same task', 'task-b'],
    ['another task', 'task-a'],
  ] as const)('keeps main-window focus suppression for %s', async (_name, mainTask) => {
    const { service: svc, deepLink: link, renderer: rendererModule } = freshWorld();
    const sessionId = sid('task-b');
    const main = makeWindow(`file:///app/index.html#/cc-agent/${mainTask}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    initService(main);
    const rendererCalls: unknown[] = [];
    const { showSessionEvent } = installRendererBridge(rendererCalls);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    await sendDoneAndNeedsReplyWith(rendererModule, sessionId);

    expect(rendererCalls).toEqual([]);
    expect(showSessionEvent).not.toHaveBeenCalled();
    expect(state.instances).toHaveLength(0);
  });

  it('review612 notifies when a focused detached window only shows task files', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('files');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const files = makeWindow(`file:///app/index.html#/cc-agent/files/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(files, { bootSession: sessionId, bootDeviceId: null });
    expect(secondary.findSecondaryWindowForSession({ sessionId })?.matchKind).toBe('navigate');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Files', kind: 'needs-reply',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 notifies when a focused detached window only shows companion settings', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('settings');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const settings = makeWindow(`file:///app/index.html#/bots/bot-a/session/${sessionId}?settings=1`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(settings, { bootSession: sessionId, bootDeviceId: null });
    expect(secondary.findSecondaryWindowForSession({ sessionId })?.matchKind).toBe('navigate');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Settings', kind: 'done',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 notifies while a detached window is booting', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('boot');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const boot = makeWindow('file:///app/index.html#/cc-agent/boot', { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(boot, { bootSession: sessionId, bootDeviceId: null });
    expect(secondary.findSecondaryWindowForSession({ sessionId })?.matchKind).toBe('booting');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Boot', kind: 'needs-reply',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 silences when a focused files window reports the task visible', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('reported-files');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const files = makeWindow(`file:///app/index.html#/cc-agent/files/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(files, { bootSession: sessionId, bootDeviceId: null });
    secondary.updateSecondaryWindowVisibleSessions(files as never, sessionId);
    expect(secondary.findSecondaryWindowForSession({ sessionId })?.matchKind).toBe('direct');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Reported files', kind: 'needs-reply',
    })).toBe(false);
    expect(state.instances).toHaveLength(0);
  });

  it('review612 notifies after the detached window closes', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('closed');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    detached.close();
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Closed', kind: 'done',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 does not suppress a remote same-ID notification for a focused detached window on another device', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('wrong-device');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}?device=computer-b`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: 'computer-b' });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Local task', kind: 'done',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 does not suppress a remote same-ID notification for a group window without a device ID', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('same-id');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const group = makeWindow('file:///app/index.html#/bots/groups/group-one', { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(group, { bootSession: 'other', bootDeviceId: null });
    secondary.updateSecondaryWindowVisibleSessions(group as never, [sessionId, 'other']);
    expect(secondary.findSecondaryWindowForSession({ sessionId, deviceId: 'different-computer' })?.matchKind).toBe('navigate');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      deviceId: 'different-computer',
      title: 'Remote task',
      kind: 'done',
      markAttention: false,
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 does not suppress a remote same-ID notification when the detached window device is unknown', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('unknown-device-remote');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: 'unrelated-boot', bootDeviceId: null });
    expect(secondary.findSecondaryWindowForSession({ sessionId, deviceId: 'different-computer' })?.matchKind).toBe('direct');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      deviceId: 'different-computer',
      title: 'Remote task',
      kind: 'done',
      markAttention: false,
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 does not suppress a local notification when the detached window device is unknown', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('unknown-device-local');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: 'unrelated-boot', bootDeviceId: null });
    expect(secondary.findSecondaryWindowForSession({ sessionId })?.matchKind).toBe('direct');
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      title: 'Local task',
      kind: 'done',
    })).toBe(true);
    expect(state.instances).toHaveLength(1);
  });

  it('review612 keeps the attention marker on the direct scheduler notification path', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('scheduler');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    vi.mocked(markSessionNeedsAttention).mockClear();
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Scheduler', kind: 'needs-reply',
    })).toBe(false);
    expect(markSessionNeedsAttention).toHaveBeenCalledWith(sessionId);
    expect(state.instances).toHaveLength(0);
  });

  it('review612 falls back to the main window when the detached files view cannot receive a deep link', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('loading');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const files = makeWindow(`file:///app/index.html#/cc-agent/files/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(files, { bootSession: sessionId, bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Files', kind: 'done', messageClientId: 'reply-loading',
    })).toBe(true);
    vi.spyOn(files.webContents, 'isLoading').mockReturnValue(true);
    state.instances[0]!.emit('click');
    expect(main.__log.focus).toBe(1);
    expect(files.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, messageClientId: 'reply-loading' },
    ]]);
    expect(files.__log.sends).toEqual([]);
  });

  it('review612 falls back to the main window when the matching detached window has an unknown device', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('unknown-device-click');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: 'unrelated-boot', bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId,
      deviceId: 'different-computer',
      title: 'Remote task',
      kind: 'done',
      markAttention: false,
    })).toBe(true);
    state.instances[0]!.emit('click');
    expect(main.__log.focus).toBe(1);
    expect(main.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, deviceId: 'different-computer' },
    ]]);
    expect(detached.__log.focus).toBe(0);
    expect(detached.__log.sends).toEqual([]);
  });

  it('review612 preserves the reply position in a direct detached window', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('reply');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Reply', kind: 'done', messageClientId: 'reply-position',
    })).toBe(true);
    state.instances[0]!.emit('click');
    expect(detached.__log.focus).toBe(1);
    expect(detached.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, messageClientId: 'reply-position' },
    ]]);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('review612 falls back to the main window when the detached window switches task before click', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('switched');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Switched', kind: 'done', messageClientId: 'reply-switched',
    })).toBe(true);
    detached.webContents.getURL = () => 'file:///app/index.html#/cc-agent/next';
    state.instances[0]!.emit('click');
    expect(detached.__log.focus).toBe(0);
    expect(detached.__log.sends).toEqual([]);
    expect(main.__log.focus).toBe(1);
    expect(main.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, messageClientId: 'reply-switched' },
    ]]);
  });

  it('review612 falls back to the main window when the detached window switches device before click', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('device-swap');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Device swap', kind: 'done', messageClientId: 'reply-device-swap',
    })).toBe(true);
    detached.webContents.getURL = () => `file:///app/index.html#/cc-agent/${sessionId}?device=else`;
    state.instances[0]!.emit('click');
    expect(detached.__log.focus).toBe(0);
    expect(detached.__log.sends).toEqual([]);
    expect(main.__log.focus).toBe(1);
    expect(main.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, messageClientId: 'reply-device-swap' },
    ]]);
  });

  it('review612 routes the reply position to the matching detached window when the main window also shows the task', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('main-and-detached');
    const main = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Both', kind: 'done', messageClientId: 'reply-both',
    })).toBe(true);
    state.instances[0]!.emit('click');
    expect(detached.__log.focus).toBe(1);
    expect(detached.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, messageClientId: 'reply-both' },
    ]]);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('review612 routes the reply position to one of two detached windows', () => {
    const { service: svc, deepLink: link } = freshWorld();
    const sessionId = sid('two-detached');
    const main = makeWindow('file:///app/index.html#/cc-agent/other');
    const first = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    const second = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(first, { bootSession: sessionId, bootDeviceId: null });
    registerWindow(second, { bootSession: sessionId, bootDeviceId: null });
    expect(svc.showDesktopSessionEvent(() => main as never, {
      sessionId, title: 'Two', kind: 'done', messageClientId: 'reply-two',
    })).toBe(true);
    state.instances[0]!.emit('click');
    const focused = [first, second].filter((win) => win.__log.focus === 1);
    const sent = [first, second].filter((win) => win.__log.sends.length > 0);
    expect(focused).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.__log.sends).toEqual([[
      'deep-link:navigate',
      { type: 'session', id: sessionId, messageClientId: 'reply-two' },
    ]]);
    expect(main.__log.focus).toBe(0);
    expect(main.__log.sends).toEqual([]);
  });

  it('suppresses desktop, mobile push, and Feishu notifications while a focused detached window views the local task', async () => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('push-quiet');
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    const feishu = initService(main, { feishuOwnerOpenId: 'ou_owner' });
    const handler = state.handlers.get('notification:show-session-event')!;

    for (const kind of ['done', 'error', 'needs-reply'] as const) {
      await handler({ sender: { id: 1 } }, {
        sessionId,
        title: `Task ${kind}`,
        kind,
        channels: { desktop: true, mobile: true, feishu: true },
      });
      await flushAsync();
    }

    expect(state.instances).toHaveLength(0);
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(feishu.sendMarkdownText).not.toHaveBeenCalled();
    expect(feishu.sendText).not.toHaveBeenCalled();
  });

  it.each([
    ['unfocused', { focused: false, visible: true, minimized: false }],
    ['minimized', { focused: true, visible: true, minimized: true }],
    ['hidden', { focused: true, visible: false, minimized: false }],
  ] as const)('still sends desktop, mobile push, and Feishu notifications when the detached window is %s', async (_name, options) => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('push-not-viewing');
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, options);
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    const feishu = initService(main, { feishuOwnerOpenId: 'ou_owner' });
    const handler = state.handlers.get('notification:show-session-event')!;

    for (const kind of ['done', 'needs-reply'] as const) {
      await handler({ sender: { id: 1 } }, {
        sessionId,
        title: `Task ${kind}`,
        kind,
        channels: { desktop: true, mobile: true, feishu: true },
      });
      await flushAsync();
    }

    expect(state.instances).toHaveLength(2);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(2);
    expect(feishu.sendMarkdownText).toHaveBeenCalledTimes(2);
  });

  it('still delivers mobile push and Feishu needs-reply alerts when the focused detached window views another task', async () => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('other-task-needs-reply');
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const detached = makeWindow('file:///app/index.html#/cc-agent/different-task', { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: 'different-task', bootDeviceId: null });
    const feishu = initService(main, {
      feishuOwnerOpenId: 'ou_owner',
      pendingInteractionAlert: () => ({
        permission: { requestId: 'perm-1', toolName: 'Bash', summary: 'Run command' } as never,
      }),
    });
    const handler = state.handlers.get('notification:show-session-event')!;

    await handler({ sender: { id: 1 } }, {
      sessionId,
      title: 'Approval needed',
      kind: 'needs-reply',
      channels: { desktop: true, mobile: true, feishu: true },
    });
    await flushAsync();

    expect(state.instances).toHaveLength(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({
      sessionId,
      kind: 'needs-reply',
      permission: expect.objectContaining({ requestId: 'perm-1' }),
    }));
    expect(feishu.sendMarkdownText).toHaveBeenCalledTimes(1);
  });

  it('still sends desktop, mobile push, and Feishu notifications when the focused detached window only shows task files', async () => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('files-view-push');
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const files = makeWindow(`file:///app/index.html#/cc-agent/files/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(files, { bootSession: sessionId, bootDeviceId: null });
    const feishu = initService(main, { feishuOwnerOpenId: 'ou_owner' });
    const handler = state.handlers.get('notification:show-session-event')!;

    await handler({ sender: { id: 1 } }, {
      sessionId,
      title: 'Files task',
      kind: 'needs-reply',
      channels: { desktop: true, mobile: true, feishu: true },
    });
    await flushAsync();

    expect(state.instances).toHaveLength(1);
    expect(sendMobileSessionNotify).toHaveBeenCalledTimes(1);
    expect(feishu.sendMarkdownText).toHaveBeenCalledTimes(1);
  });

  it('keeps remote device notifications untouched while a focused detached window views a local task with the same id', async () => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('remote-same-id-push');
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: true });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    const feishu = initService(main, { feishuOwnerOpenId: 'ou_owner' });
    const handler = state.handlers.get('notification:show-session-event')!;

    await handler({ sender: { id: 1 } }, {
      sessionId,
      title: 'Remote task',
      kind: 'done',
      markAttention: false,
      remoteDeviceId: 'remote-mac',
      channels: { desktop: false, mobile: false, feishu: true },
    });
    await flushAsync();

    expect(feishu.sendMarkdownText).toHaveBeenCalledTimes(1);
  });

  it('suppresses desktop, mobile push, and Feishu notifications when the detached window gains focus during preview drain', async () => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('focus-during-drain');
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    const feishu = initService(main, { feishuOwnerOpenId: 'ou_owner' });
    let releaseDrain!: () => void;
    vi.mocked(drainPersistQueue).mockImplementation(
      () => new Promise<void>((resolve) => { releaseDrain = resolve; }),
    );
    const handler = state.handlers.get('notification:show-session-event')!;

    await handler({ sender: { id: 1 } }, {
      sessionId,
      title: 'Draining task',
      kind: 'done',
      channels: { desktop: true, mobile: true, feishu: true },
    });
    await flushAsync();
    detached.focus();
    releaseDrain();
    await flushAsync();

    expect(state.instances).toHaveLength(0);
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(feishu.sendMarkdownText).not.toHaveBeenCalled();
  });

  it('suppresses input-handoff Feishu notifications while a focused detached window views the local task', async () => {
    const { deepLink: link } = freshWorld();
    const sessionId = sid('handoff-quiet');
    const requestId = `req-${sessionId}`;
    const main = makeWindow('file:///app/index.html#/cc-agent/other', { focused: false });
    const detached = makeWindow(`file:///app/index.html#/cc-agent/${sessionId}`, { focused: false });
    link.setDeepLinkMainWindow(main as never);
    registerWindow(detached, { bootSession: sessionId, bootDeviceId: null });
    const feishu = initService(main, { feishuOwnerOpenId: 'ou_owner' });
    const handler = state.handlers.get('notification:show-session-event')!;

    let resolveOwnership!: (handled: boolean) => void;
    void notifyInputHandoffOnce(
      sessionId,
      requestId,
      () => new Promise<boolean>((resolve) => { resolveOwnership = resolve; }),
    );
    try {
      const pending = handler({ sender: { id: 1 } }, {
        sessionId,
        title: 'Handoff task',
        kind: 'needs-reply',
        markAttention: false,
        inputHandoffRequestId: requestId,
        channels: { desktop: false, mobile: false, feishu: true },
      });
      await flushAsync();
      detached.focus();
      resolveOwnership(false);
      await pending;

      expect(feishu.sendMarkdownText).not.toHaveBeenCalled();
    } finally {
      forgetInputHandoffNotice(sessionId, requestId);
    }
  });
});

async function sendDoneAndNeedsReplyWith(
  rendererModule: typeof renderer,
  sessionId: string,
) {
  rendererModule.sendSessionEventNotification(sessionId, 'Detached Done', 'done');
  await flushAsync();
  rendererModule.sendSessionEventNotification(sessionId, 'Detached Confirm', 'needs-reply');
  await flushAsync();
}
