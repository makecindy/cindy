import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  boundaries: new Set<() => void>(),
  owner: 'owner-a',
  window: undefined as any,
  handlers: new Map<string, (...args: any[]) => any>(),
  listeners: new Map<string, Set<(...args: any[]) => any>>(),
  trusted: true,
  send: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPreferredSystemLanguages: () => ['zh-CN'],
  },
  BrowserWindow: {
    fromWebContents: (contents: any) => contents === mock.window?.webContents ? mock.window : null,
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => mock.handlers.set(channel, handler),
    removeHandler: (channel: string) => mock.handlers.delete(channel),
    on: (channel: string, listener: (...args: any[]) => any) => {
      let set = mock.listeners.get(channel);
      if (!set) {
        set = new Set();
        mock.listeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener: (channel: string, listener: (...args: any[]) => any) => {
      mock.listeners.get(channel)?.delete(listener);
    },
  },
}));

vi.mock('../../windowFocusClassifier.js', () => ({
  isAppContentWindow: (window: any) => window === mock.window && mock.trusted,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => `local:${mock.owner}:1`,
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: (listener: () => void) => {
    mock.boundaries.add(listener);
    return () => { mock.boundaries.delete(listener); };
  },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }) }));

import { registerLocalAgentConfirmationIpc } from '../confirmation.js';
import { serveLocalAgentWindow } from '../attached.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  mock.owner = 'owner-a';
  mock.trusted = true;
  mock.handlers.clear();
  mock.listeners.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('attached local application confirmation relay', () => {
  it('wakes a hidden main window before prompting for local app authorization', async () => {
    let visible = false;
    const focusWindow = vi.fn(() => {
      visible = true;
      return true;
    });
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      send: mock.send,
      isDestroyed: () => false,
      mainFrame: { url: 'http://localhost:5173', parent: null },
    });
    mock.window = Object.assign(new EventEmitter(), {
      webContents: contents,
      isVisible: () => visible,
      isMinimized: () => false,
      isDestroyed: () => false,
    });
    registerLocalAgentConfirmationIpc(() => mock.window, { focusWindow });
    mock.send.mockImplementation((channel: string, payload: any) => {
      if (channel !== 'local-agent:confirmation') return;
      mock.handlers.get('local-agent:confirmation:answer')!(
        { sender: contents, senderFrame: contents.mainFrame },
        payload.requestId,
        true,
      );
    });
    const controller = new AbortController();
    let answer: Record<string, unknown> | undefined;
    let waits = 0;
    const proxy = {
      invoke: vi.fn(async (_entry: unknown, args: any[]) => {
        if (args[0]?.wait === true) {
          waits += 1;
          if (waits === 1) {
            return {
              ticket: 'ticket-1',
              title: 'Connect',
              message: 'Allow this application?',
              detail: 'detail',
              confirmText: 'Allow',
              cancelText: 'Deny',
            };
          }
          controller.abort();
          return false;
        }
        answer = args[0];
        return true;
      }),
    };
    const control = {
      channel: 'local-agent:confirmation:answer:v2',
      nativeOnly: true,
      documentScope: 'connection',
    };
    await serveLocalAgentWindow(
      () => mock.window,
      mock.window,
      proxy as any,
      control as any,
      { id: 'doc-1', signal: controller.signal },
    );
    expect(focusWindow).toHaveBeenCalledExactlyOnceWith(mock.window);
    expect(answer).toEqual({ ticket: 'ticket-1', accepted: true });
  });
});
