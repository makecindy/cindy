// @vitest-environment jsdom
import { parseSettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { isValidPluginResourceId } from '@cindy/plugin-protocol';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ instances: [] as Array<{ emit(event: string): void }> }));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeNotification extends EventEmitter {
    static isSupported = () => true;
    constructor() { super(); state.instances.push(this); }
    show() {}
    close() {}
  }
  return {
    app: { isPackaged: true, focus: vi.fn() },
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
    BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
    Notification: FakeNotification,
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromBuffer: () => ({ isEmpty: () => true }) },
  };
});
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (value: string) => value,
}));
vi.mock('../appBadgeService', () => ({ markSessionNeedsAttention: vi.fn() }));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../localDb/sessionFlagRegistry', () => ({ isSessionNotificationsMutedSync: () => false }));
vi.mock('../device-link', () => ({ sendMobileSessionNotify: vi.fn(() => true), getMobileNotifyGeneration: vi.fn(() => 7) }));
vi.mock('../localDb/sessionNotificationPreview', () => ({ readSessionNotificationPreview: vi.fn(async () => ({})) }));
vi.mock('../localDb/sessionActiveTurn', () => ({
  drainSessionActiveTurnWrites: vi.fn(async () => undefined),
  getSessionNotificationTurnSignal: vi.fn(() => undefined),
}));
vi.mock('../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'account-a:1' }),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../messagePersistBroadcaster.desktop', () => ({ drainPersistQueue: vi.fn(async () => undefined) }));
vi.mock('../agent-island/companionIdentity', () => ({ companionAvatarThumbnail: vi.fn(async () => undefined) }));

import * as service from '../notificationService';
import type { ChatMessageNotification } from '../maker-ipc/chatMessageNotifications';
import { setDeepLinkMainWindow } from '../deepLink';
import { registerSecondaryAppWindow, unregisterSecondaryAppWindow } from '../secondaryWindowRegistry';

const GROUP = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '22222222-2222-4222-8222-222222222222';
const ROOT = '33333333-3333-4333-8333-333333333333';
type WindowOptions = { focused?: boolean; visible?: boolean; minimized?: boolean; loading?: boolean };

function makeWindow(url: string, options: WindowOptions = {}) {
  let currentUrl = url;
  let destroyed = false;
  const loading = options.loading ?? false;
  const sends: Array<[string, unknown]> = [];
  const listeners = new Map<string, Array<() => void>>();
  const add = (event: string, listener: () => void) => {
    listeners.set(event, [...(listeners.get(event) ?? []), listener]);
  };
  const emit = (event: string) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener();
  };
  const log = { show: 0, restore: 0, focus: 0, sends };
  const win = {
    isDestroyed: () => destroyed,
    isVisible: () => options.visible ?? true,
    isMinimized: () => options.minimized ?? false,
    isFocused: () => options.focused ?? false,
    show: () => { options.visible = true; log.show += 1; },
    restore: () => { options.minimized = false; log.restore += 1; },
    focus: () => { options.focused = true; log.focus += 1; },
    moveTop: () => {},
    setAlwaysOnTop: () => {},
    on: (event: string, listener: () => void) => { add(event, listener); return win; },
    once: (event: string, listener: () => void) => { add(event, listener); return win; },
    removeListener: (event: string, listener: () => void) => {
      listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== listener));
    },
    emit,
    close: () => { destroyed = true; emit('closed'); },
    webContents: {
      getURL: () => currentUrl,
      isLoading: () => loading,
      isDestroyed: () => destroyed,
      send: (channel: string, payload: unknown) => { sends.push([channel, payload]); },
      on: (event: string, listener: () => void) => { add(`wc:${event}`, listener); return win.webContents; },
      once: (event: string, listener: () => void) => { add(`wc:${event}`, listener); return win.webContents; },
    },
    setUrl: (next: string) => { currentUrl = next; },
    emitWebContents: (event: string) => emit(`wc:${event}`),
    log,
  };
  return win;
}

const createdWindows: Array<ReturnType<typeof makeWindow>> = [];

function registerWindow(win: ReturnType<typeof makeWindow>, bootSession = `/bots/groups/${GROUP}`) {
  createdWindows.push(win);
  registerSecondaryAppWindow(win as never, { bootSession, bootDeviceId: null });
}

function groupUrl(extra = '') {
  return `file:///app/index.html#/bots/groups/${GROUP}${extra ? `?${extra}` : ''}`;
}

function chatPayload(overrides: Partial<ChatMessageNotification> = {}): ChatMessageNotification {
  return {
    groupId: GROUP,
    groupName: 'Release',
    messageId: MESSAGE,
    conversationKind: 'group',
    senderName: 'Mochi',
    avatar: '',
    preview: 'hello',
    ...overrides,
  };
}

async function clickChatNotification(payload: ChatMessageNotification) {
  await service.showDesktopChatMessage(payload, () => true);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(state.instances).toHaveLength(1);
  state.instances[0]!.emit('click');
}

const preloadSource = readFileSync(resolve(process.cwd(), 'src/preload/preload.ts'), 'utf8');
const preloadStart = preloadSource.indexOf('  onDeepLinkNavigate: (');
const preloadEnd = preloadSource.indexOf('  takePendingDeepLink: (', preloadStart);
if (preloadStart < 0 || preloadEnd <= preloadStart) throw new Error('onDeepLinkNavigate bridge not found');
const compiledBridge = ts.transpileModule(`const bridge = {${preloadSource.slice(preloadStart, preloadEnd)}};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function connectPreload() {
  let listener: ((payload: unknown) => void) | undefined;
  const bridge = new Function(
    'parseSettingsNavigationTarget', 'fanOutDeepLinkNavigate', 'isDeepLinkProviderConnectId', 'isValidPluginResourceId',
    `${compiledBridge}; return bridge;`,
  )(
    parseSettingsNavigationTarget,
    (callback: (payload: unknown) => void) => {
      listener = callback;
      return () => { listener = undefined; };
    },
    () => false,
    isValidPluginResourceId,
  ) as { onDeepLinkNavigate(callback: (payload: unknown) => void): () => void };
  const received: Array<Record<string, unknown>> = [];
  bridge.onDeepLinkNavigate((payload) => received.push(payload as Record<string, unknown>));
  return { received, deliver: (payload: unknown) => listener?.(payload) };
}

describe('group chat notification window routing', () => {
  beforeEach(() => { state.instances.length = 0; });

  afterEach(() => {
    for (const win of createdWindows) {
      if (!win.isDestroyed()) win.close();
      unregisterSecondaryAppWindow(win as never);
    }
    createdWindows.length = 0;
    setDeepLinkMainWindow(null);
  });

  it('opens a group message in the detached group window and focuses it', async () => {
    const main = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: true });
    const detached = makeWindow(groupUrl(), { minimized: true });
    setDeepLinkMainWindow(main as never);
    registerWindow(detached);
    await clickChatNotification(chatPayload({ threadRootId: ROOT }));
    expect(detached.log.sends).toEqual([['deep-link:navigate', {
      type: 'chat-message', groupId: GROUP, messageId: MESSAGE, threadRootId: ROOT,
    }]]);
    expect(detached.log.restore).toBe(1);
    expect(detached.log.focus).toBe(1);
    expect(main.log.sends).toEqual([]);
  });

  it('opens a direct message in the detached direct window with the direct marker', async () => {
    const main = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: true });
    const detached = makeWindow(groupUrl('conversationKind=direct'));
    setDeepLinkMainWindow(main as never);
    registerWindow(detached);
    await clickChatNotification(chatPayload({ conversationKind: 'direct' }));
    expect(detached.log.sends).toEqual([['deep-link:navigate', {
      type: 'chat-message', groupId: GROUP, messageId: MESSAGE, conversationKind: 'direct',
    }]]);
    expect(main.log.sends).toEqual([]);
  });

  const fallbackCases: Array<[string, 'none' | 'loading' | 'destroyed', 'group' | 'direct']> = [
    ['no detached window', 'none', 'group'],
    ['no detached window for direct message', 'none', 'direct'],
    ['detached window loading', 'loading', 'group'],
    ['detached window destroyed', 'destroyed', 'group'],
  ];
  it.each(fallbackCases)('falls back to the main window when %s', async (_label, detachedState, kind) => {
    const main = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: true });
    setDeepLinkMainWindow(main as never);
    if (detachedState !== 'none') {
      const detached = makeWindow(groupUrl(kind === 'direct' ? 'conversationKind=direct' : ''), {
        loading: detachedState === 'loading',
      });
      registerWindow(detached);
      if (detachedState === 'destroyed') detached.close();
    }
    await clickChatNotification(chatPayload({ conversationKind: kind }));
    expect(main.log.sends).toEqual([['deep-link:navigate', {
      type: 'chat-message', groupId: GROUP, messageId: MESSAGE,
      ...(kind === 'direct' ? { conversationKind: 'direct' } : {}),
    }]]);
  });

  it('queues a booting detached window and delivers once boot navigation finishes', async () => {
    const main = makeWindow('file:///app/index.html#/cc-agent/task-a', { focused: true });
    const detached = makeWindow(`file:///app/index.html?secondaryWindow=1&bootSession=${encodeURIComponent(`/bots/groups/${GROUP}`)}#/cc-agent/boot`);
    setDeepLinkMainWindow(main as never);
    registerWindow(detached);
    await clickChatNotification(chatPayload({ threadRootId: ROOT }));
    expect(detached.log.sends).toEqual([]);
    expect(main.log.sends).toEqual([]);
    expect(detached.log.focus).toBe(1);
    detached.setUrl(groupUrl());
    detached.emitWebContents('did-navigate-in-page');
    expect(detached.log.sends).toEqual([['deep-link:navigate', {
      type: 'chat-message', groupId: GROUP, messageId: MESSAGE, threadRootId: ROOT,
    }]]);
  });

  it.each([
    ['direct', { conversationKind: 'direct', threadRootId: ROOT }, { conversationKind: 'direct', threadRootId: ROOT }],
    ['group', { conversationKind: 'group' }, {}],
    ['other', { conversationKind: 'other' }, {}],
    ['missing', {}, {}],
  ] as const)('preload chat-message bridge keeps only direct marker for %s', (_label, extra, expected) => {
    const { received, deliver } = connectPreload();
    deliver({ type: 'chat-message', groupId: GROUP, messageId: MESSAGE, ...extra });
    expect(received).toEqual([{ type: 'chat-message', groupId: GROUP, messageId: MESSAGE, ...expected }]);
  });
});
