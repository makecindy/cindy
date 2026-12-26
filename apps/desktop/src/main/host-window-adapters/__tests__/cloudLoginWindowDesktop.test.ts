import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { CLOUD_CLIENT_CHANNELS } from '../../../shared/cloudSettingsChannels.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../../shared/cloudLoginWindow.js';
import type { CloudInstanceLoginView } from '../../../shared/cloudInstanceLogin.js';

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  handleCalls: [] as string[],
  quitListeners: [] as Array<() => void>,
  openExternal: vi.fn(async (_url: string) => {}),
  fetch: vi.fn<typeof fetch>(),
  pending: false,
  mode: 'cloud' as 'cloud' | 'local' | 'signed-out',
  owner: 'member-a' as string | null,
  generation: 1,
  authenticated: true,
  ownerBoundaryPending: false,
  realm: 'global' as 'cn' | 'global',
  authBaseUrl: 'https://auth.example.test' as string | null,
  authChanged: undefined as (() => void) | undefined,
  sessionInvalidated: undefined as (() => void) | undefined,
}));

vi.mock('electron', () => ({
  app: {
    once: (name: string, fn: () => void) => {
      if (name === 'before-quit') mock.quitListeners.push(fn);
    },
  },
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      mock.handleCalls.push(channel);
      mock.handlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      mock.handlers.delete(channel);
    },
  },
  net: { fetch: mock.fetch },
  shell: { openExternal: mock.openExternal },
}));

vi.mock('../../authManager.js', () => ({
  getAuthState: () => ({
    mode: mock.mode,
    dataOwnerId: mock.owner,
    ownerGeneration: mock.generation,
    isAuthenticated: mock.authenticated,
    ownerBoundaryPending: mock.ownerBoundaryPending,
    canEnterApp: mock.authenticated && !!mock.owner,
  }),
  peekCommittedAuthIdentity: () => null,
  getAccessToken: () => null,
  getActiveAuthRealm: () => mock.realm,
  getDeviceId: () => 'desktop-a',
  onAuthStateChange: (cb: () => void) => {
    mock.authChanged = cb;
    return () => {};
  },
}));

vi.mock('../../authManager', () => ({
  getAuthState: () => ({
    mode: mock.mode,
    dataOwnerId: mock.owner,
    ownerGeneration: mock.generation,
    isAuthenticated: mock.authenticated,
    ownerBoundaryPending: mock.ownerBoundaryPending,
    canEnterApp: mock.authenticated && !!mock.owner,
  }),
  peekCommittedAuthIdentity: () => null,
  getAccessToken: () => null,
  getActiveAuthRealm: () => mock.realm,
  getDeviceId: () => 'desktop-a',
  onAuthStateChange: (cb: () => void) => {
    mock.authChanged = cb;
    return () => {};
  },
}));

vi.mock('../../appSessionState.js', () => ({
  onAppSessionInvalidated: (cb: () => void) => {
    mock.sessionInvalidated = cb;
    return () => {};
  },
  isAppSessionBoundaryPending: () => mock.pending,
  peekCommittedAppSession: () => null,
}));

vi.mock('../../appSessionState', () => ({
  onAppSessionInvalidated: (cb: () => void) => {
    mock.sessionInvalidated = cb;
    return () => {};
  },
  isAppSessionBoundaryPending: () => mock.pending,
  peekCommittedAppSession: () => null,
}));

vi.mock('../../i18n.desktop', () => ({
  getResolvedMainLocale: () => 'en',
  t: () => 'Cloud login',
}));

vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpointForRealm: () => {
    if (mock.authBaseUrl === null) throw new Error('missing endpoint');
    return mock.authBaseUrl;
  },
}));

vi.mock('../../clientEndpointsService', () => ({
  getClientEndpointForRealm: () => {
    if (mock.authBaseUrl === null) throw new Error('missing endpoint');
    return mock.authBaseUrl;
  },
}));

vi.mock('../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: (event: { trusted?: boolean }) => {
    if (!event?.trusted) throw new Error('[PERMISSION_DENIED] Untrusted sender');
  },
}));

import { ipcMain } from 'electron';
import { claimProxiedChannels } from '../../host-delegation.js';
import { registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { cloudLoginWindowLifecycle, registerCloudSettingsClientIpc } from '../../cloud-settings-client/runtime.js';
import {
  createHostCloudLoginRuntimeHooks,
  invokeHostCloudLoginWindow,
  isHostCloudLoginChannel,
} from '../cloudLoginWindow.desktop.js';

function createFakeWindow() {
  let visible = false;
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const webContents = Object.assign(new EventEmitter(), {
    id: 201,
    isDestroyed: () => false,
    getURL: () => 'https://app.invalid/index.html?cloudLoginWindow=1',
    send: vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    }),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => visible,
    isFullScreen: () => false,
    show: vi.fn(() => { visible = true; win.emit('show'); }),
    moveTop: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
    hide: vi.fn(() => { visible = false; win.emit('hide'); }),
    destroy: vi.fn(),
    setTitle: vi.fn(),
  });
  return { win, webContents, sent };
}

describe('cloudLoginWindow.desktop attached single-writer integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.pending = false;
    mock.mode = 'cloud';
    mock.owner = 'member-a';
    mock.generation = 1;
    mock.authenticated = true;
    mock.ownerBoundaryPending = false;
    mock.realm = 'global';
    mock.authBaseUrl = 'https://auth.example.test';
  });

  afterEach(() => {
    cloudLoginWindowLifecycle.reset();
  });

  it('claims all 17 cloud login and settings channels of wave4-cloud-windows uniquely, keeps native state/presented/locale/completed, and enforces auth origin without local accessToken', async () => {
    const opener = Object.assign(new EventEmitter(), {
      id: 101,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const generic = Object.assign(new EventEmitter(), {
      id: 102,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const child = createFakeWindow();
    const createWindow = vi.fn(() => child.win as never);

    const hostCalls: Array<{ channel: string; args: readonly unknown[]; docId?: string }> = [];
    const sampleView: CloudInstanceLoginView = {
      handle: '11111111-2222-4333-8444-555555555555',
      state: { step: 'identifier', providers: { region: 'global', attribution: 'email', email: true, phone: false, social: ['google'] } },
      complete: false,
    };
    const proxy = {
      invoke: vi.fn(async (entry: { channel: string }, args: readonly unknown[], doc?: { id?: string }) => {
        hostCalls.push({ channel: entry.channel, args, docId: doc?.id });
        const input = args[0] as Record<string, unknown>;
        if (entry.channel === CLOUD_CLIENT_CHANNELS.instanceUpgrade) {
          return { operationId: 'upg-1', phase: 'updating', active: true, updatedAtMs: 1 };
        }
        if (entry.channel === CLOUD_LOGIN_WINDOW.open) {
          return {
            generation: typeof input.minGeneration === 'number' ? input.minGeneration : 1,
            target: { deviceId: String(input.deviceId), name: 'Cloud Box', ordinal: 1 },
            reused: false,
          };
        }
        if (entry.channel === CLOUD_LOGIN_WINDOW.ready) {
          return { generation: Number(input.generation), target: { deviceId: 'cloud-a', name: 'Cloud Box', ordinal: 1 } };
        }
        if (entry.channel === CLOUD_LOGIN_WINDOW.start) return sampleView;
        if (entry.channel === CLOUD_LOGIN_WINDOW.dispatch) {
          return {
            view: { ...sampleView, state: { step: 'browser-redirect', label: 'Google' } },
            completed: false,
            openExternalUrl: 'https://auth.example.test/api/auth/social/google/authorize?device_id=cloud-a',
          };
        }
        if (entry.channel === CLOUD_LOGIN_WINDOW.poll) {
          return { view: { ...sampleView, complete: true }, completed: true };
        }
        return undefined;
      }),
      captureEvent: vi.fn(() => async () => {}),
      invalidate: vi.fn(),
      retireDocument: vi.fn(),
    };

    const entries = HOST_IPC_FAMILIES['wave4-cloud-windows'];
    expect(entries).toHaveLength(27);
    const cloudWindowEntries = entries.filter(entry => /^cloud-(?:login-window|settings-client):/.test(entry.channel));
    expect(cloudWindowEntries).toHaveLength(17);
    const routed = registerHostIpcProxies({
      ipcMain: ipcMain as never,
      proxy: proxy as never,
      entries,
      admit: {
        'trusted-app-renderer': (event) => {
          if (!(event as unknown as { trusted?: boolean }).trusted) throw new Error('[PERMISSION_DENIED] Untrusted');
        },
        'trusted-main-shell-renderer': () => {},
        'trusted-main-window-main-frame': () => {},
      },
      invoke(event, entry, args, document) {
        if (isHostCloudLoginChannel(entry.channel)) {
          return invokeHostCloudLoginWindow(event, entry.channel, args, document, (key, body, caller) =>
            proxy.invoke(findHostIpcEntry(key, entries)!, [body], caller));
        }
        return proxy.invoke(entry, args, document);
      },
    });
    const dropped: string[] = [];
    claimProxiedChannels(ipcMain, channel => dropped.push(channel), routed, []);

    const isOpenSender = (sender: unknown) => sender === opener;
    registerCloudSettingsClientIpc({
      title: () => 'Cloud login',
      isOpenSender: isOpenSender as never,
      createWindow,
      hostWindow: createHostCloudLoginRuntimeHooks(isOpenSender as never),
    });

    for (const entry of cloudWindowEntries) {
      expect(dropped).toContain(entry.channel);
    }
    expect(dropped).toContain(CLOUD_CLIENT_CHANNELS.instanceUpgrade);
    expect(dropped).not.toContain(CLOUD_LOGIN_WINDOW.state);
    expect(dropped).not.toContain(CLOUD_LOGIN_WINDOW.presented);
    expect(mock.handlers.has(CLOUD_LOGIN_WINDOW.state)).toBe(true);
    expect(mock.handlers.has(CLOUD_LOGIN_WINDOW.presented)).toBe(true);

    const openerEvent = { sender: opener, trusted: true };
    const childEvent = { sender: child.webContents, trusted: true };
    const genericEvent = { sender: generic, trusted: true };

    const upgrade = await mock.handlers.get(CLOUD_CLIENT_CHANNELS.instanceUpgrade)!(openerEvent, {
      deviceId: 'cloud-a',
      requestId: '22222222-3333-4444-8555-666666666666',
    });
    expect(upgrade).toEqual({ operationId: 'upg-1', phase: 'updating', active: true, updatedAtMs: 1 });
    expect(mock.fetch).not.toHaveBeenCalled();

    await expect(mock.handlers.get(CLOUD_LOGIN_WINDOW.open)!(genericEvent, { deviceId: 'cloud-a' }))
      .rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    await mock.handlers.get(CLOUD_LOGIN_WINDOW.open)!(openerEvent, { deviceId: 'cloud-a' });
    expect(createWindow).toHaveBeenCalledTimes(1);

    await expect(mock.handlers.get(CLOUD_LOGIN_WINDOW.ready)!(openerEvent, {}))
      .rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);
    await expect(mock.handlers.get(CLOUD_LOGIN_WINDOW.ready)!(genericEvent, {}))
      .rejects.toThrow(/CLOUD_SETTINGS_SCOPE_CHANGED/);

    const state = await mock.handlers.get(CLOUD_LOGIN_WINDOW.state)!(childEvent, {}) as CloudLoginWindowState;
    expect(state).toEqual({ generation: 1, target: { deviceId: 'cloud-a', name: 'Cloud Box', ordinal: 1 } });

    const ready = await mock.handlers.get(CLOUD_LOGIN_WINDOW.ready)!(childEvent, {}) as CloudLoginWindowState;
    expect(ready.generation).toBe(1);
    await mock.handlers.get(CLOUD_LOGIN_WINDOW.presented)!(childEvent, {});
    cloudLoginWindowLifecycle.setLocale('zh-CN');
    expect(child.sent.some(entry => entry.channel === CLOUD_LOGIN_WINDOW.locale && entry.payload === 'zh-CN')).toBe(true);

    const started = await mock.handlers.get(CLOUD_LOGIN_WINDOW.start)!(childEvent, { generation: 1 }) as CloudInstanceLoginView;
    expect(started.handle).toBe(sampleView.handle);

    mock.authBaseUrl = '';
    await expect(
      mock.handlers.get(CLOUD_LOGIN_WINDOW.dispatch)!(childEvent, {
        generation: 1,
        handle: started.handle,
        action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' },
      }),
    ).rejects.toThrow(/CLOUD_SETTINGS_INVALID_RESPONSE/);
    expect(mock.openExternal).not.toHaveBeenCalled();

    mock.authBaseUrl = 'https://auth.example.test';
    await mock.handlers.get(CLOUD_LOGIN_WINDOW.dispatch)!(childEvent, {
      generation: 1,
      handle: started.handle,
      action: { type: 'start-browser', kind: 'social', providerOrConnectionId: 'google', label: 'Google' },
    });
    expect(mock.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://auth.example.test/api/auth/social/google/authorize?device_id=cloud-a',
    );

    const completed = await mock.handlers.get(CLOUD_LOGIN_WINDOW.poll)!(childEvent, {
      generation: 1,
      handle: started.handle,
    }) as CloudInstanceLoginView;
    expect(completed.complete).toBe(true);
    expect(opener.send).toHaveBeenCalledExactlyOnceWith(CLOUD_LOGIN_WINDOW.completed);
    expect(mock.fetch).not.toHaveBeenCalled();

    await mock.handlers.get(CLOUD_LOGIN_WINDOW.open)!(openerEvent, { deviceId: 'cloud-a' });
    const reopenedState = await mock.handlers.get(CLOUD_LOGIN_WINDOW.state)!(childEvent, {}) as CloudLoginWindowState;
    expect(reopenedState.generation).toBeGreaterThan(1);
    const closeCountBefore = hostCalls.filter(call => call.channel === CLOUD_LOGIN_WINDOW.close).length;
    mock.owner = 'member-b';
    mock.generation = 2;
    mock.authChanged?.();
    await Promise.resolve();
    expect(hostCalls.filter(call => call.channel === CLOUD_LOGIN_WINDOW.close).length).toBe(closeCountBefore + 1);
  });
});
