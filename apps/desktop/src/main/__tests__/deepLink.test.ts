import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { app, BrowserWindow } from 'electron';
import { previewProviderImport } from '../provider-import/providerImport';
import { registerWindowsDeepLinkName } from '../deepLinkWindowsRegistration';
import { createWindowsDeepLinkHandoff, deepLinkRequestData } from '../windowsDeepLinkHandoff';
import { DEEP_LINK_SCHEMES } from '../../shared/deepLinkSchemes';

vi.mock('electron', () => ({
  app: { get isPackaged() { return false; }, focus: vi.fn(), setAsDefaultProtocolClient: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
}));
vi.mock('../deepLinkWindowsRegistration', () => ({ registerWindowsDeepLinkName: vi.fn() }));

const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../logger', () => ({ createLogger: () => logs }));
const owner = vi.hoisted(() => ({ generation: 1 }));
vi.mock('../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: String(owner.generation) }),
  isDataOwnerBroadcastScopeCurrent: (scope: { ownerScopeKey?: string }) => scope.ownerScopeKey === String(owner.generation),
}));

import { vi } from 'vitest';
import { resolveDesktopLaunchAction } from '../desktopLaunchArgv';
import { openMcpAppCindyLink, parseMcpAppCindyLink } from '../mcp-apps/cindyLinks';
import { hideWindowAfterLeavingFullscreen } from '../mainWindowCloseBehavior';
import {
  parseDeepLink,
  buildAskDeepLink,
  buildFocusDeepLink,
  buildProjectDeepLink,
  buildSessionDeepLink,
  buildHistorySessionDeepLink,
  buildSessionMessageDeepLink,
  findDeepLinkInArgv,
  redactConsumedDeepLinkInArgv,
  findOpenFolderInArgv,
  findOpenShareFileInArgv,
  DEEP_LINK_PROTOCOL,
  OPEN_FOLDER_FLAG,
  OPEN_SHARE_FILE_FLAG,
  focusAppWindow,
  focusMainWindow,
  getDeepLinkMainWindow,
  handleIncomingDeepLink,
  handleIncomingShareFile,
  openMainWindowVoiceSettings,
  openMainWindowSession,
  openMainWindowPluginEngineSettings,
  openMainWindowSettingsNavigation,
  openMainWindowDeviceManagement,
  resolveDockActivationTarget,
  sendMainWindowMessage,
  sendWindowDeepLink,
  setDeepLinkMainWindow,
  takePendingDeepLink,
  takePendingDeepLinkFromRenderer,
  mayRegisterWithOs,
  registerDeepLinkProtocol,
} from '../deepLink';
import { commitVolatileAppSession, getActiveAppSession } from '../appSessionState';

function mountMainLayout() {
  const sender = Object.assign(getDeepLinkMainWindow()!.webContents, { mainFrame: {} });
  return takePendingDeepLinkFromRenderer({ sender, senderFrame: sender.mainFrame } as unknown as Parameters<typeof takePendingDeepLinkFromRenderer>[0]);
}

function signInToMainLayout() {
  commitVolatileAppSession('cloud', 'fixture-owner');
  mountMainLayout();
}

beforeEach(() => { commitVolatileAppSession('signed-out'); });

describe('OS deep-link registration', () => {
  const defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  beforeEach(() => {
    vi.mocked(app.setAsDefaultProtocolClient).mockReset();
    vi.mocked(registerWindowsDeepLinkName).mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (defaultAppDescriptor) Object.defineProperty(process, 'defaultApp', defaultAppDescriptor);
    else Reflect.deleteProperty(process, 'defaultApp');
  });

  it.each([true, undefined])('preserves installed handlers in dev (defaultApp=%s)', defaultApp => {
    Object.defineProperty(process, 'defaultApp', { value: defaultApp, configurable: true });
    const handlers = new Map(DEEP_LINK_SCHEMES.map(scheme => [scheme, 'installed-client']));
    vi.mocked(app.setAsDefaultProtocolClient).mockImplementation(scheme => {
      handlers.set(scheme, 'stock-electron');
      return true;
    });

    registerDeepLinkProtocol();

    expect([...handlers.values()]).toEqual(DEEP_LINK_SCHEMES.map(() => 'installed-client'));
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    expect(registerWindowsDeepLinkName).not.toHaveBeenCalled();
  });

  it.each(['--smoke-test', '--no-protocol-registration'])('preserves installed handlers for %s', flag => {
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true);
    const argv = process.argv;
    process.argv = ['cindy', flag];
    try {
      registerDeepLinkProtocol();
      expect(mayRegisterWithOs()).toBe(false);
      expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
      expect(registerWindowsDeepLinkName).not.toHaveBeenCalled();
    } finally {
      process.argv = argv;
    }
  });

  it('registers every supported scheme for packaged clients without a dev launch command', () => {
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true);
    vi.mocked(app.setAsDefaultProtocolClient).mockReturnValue(true);

    registerDeepLinkProtocol();

    expect(vi.mocked(app.setAsDefaultProtocolClient).mock.calls).toEqual(DEEP_LINK_SCHEMES.map(scheme => [scheme]));
    expect(vi.mocked(registerWindowsDeepLinkName).mock.calls).toEqual(DEEP_LINK_SCHEMES.map(scheme => [scheme]));
  });

  it('does not write a Windows display name for a scheme whose registration failed', () => {
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true);
    vi.mocked(app.setAsDefaultProtocolClient).mockImplementation(scheme => scheme !== DEEP_LINK_SCHEMES[0]);

    registerDeepLinkProtocol();

    expect(vi.mocked(app.setAsDefaultProtocolClient).mock.calls).toEqual(DEEP_LINK_SCHEMES.map(scheme => [scheme]));
    expect(vi.mocked(registerWindowsDeepLinkName).mock.calls).toEqual(DEEP_LINK_SCHEMES.slice(1).map(scheme => [scheme]));
  });
});

function providerImportUrl(scheme: 'cindy' | 'xdt-maker'): string {
  const payload = {
    kind: 'custom',
    name: 'Deep Link Import',
    auth: { method: 'apiKey', apiKey: 'sk-must-stay-in-main' },
    endpoints: [
      {
        protocol: 'openai-chat',
        baseUrl: 'https://api.example.test/v1',
        models: ['demo-model'],
      },
    ],
  };
  return `${scheme}://provider/import?v=1&data=${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

describe('cloud computer device links', () => {
  it('focuses only an exact device ID in the local device list', () => {
    expect(parseDeepLink('cindy://devices/guest-42')).toEqual({
      type: 'settings', tab: 'remote-control', focusDeviceId: 'guest-42',
    });
    for (const suffix of ['/restart', '?action=delete', '#extra', '%2f']) {
      expect(parseDeepLink('cindy://devices/guest-42' + suffix)).toBeNull();
    }
  });
});

describe('history task links', () => {
  it.each([
    ['task/一', 'host', 'task/一', 'host'],
    ['local::task', 'host', 'task', 'host'],
    ['other::task', 'host', 'task', 'other'],
  ])('routes %s to its owning computer', (key, localDeviceId, sessionId, deviceId) => {
    const url = buildHistorySessionDeepLink(key, localDeviceId);
    expect(parseDeepLink(url)).toEqual({ type: 'session', id: sessionId, deviceId });
    expect(new URL(url).searchParams.get('device')).toBe(deviceId);
    expect(url).not.toContain('::');
  });
});

describe('gift card link', () => {
  const code = 'G0123456789ABCDE';
  it('yields the canonical redeem code for the forms the gift page and users produce', () => {
    for (const link of ['cindy://gift/G0123456789ABCDE', 'cindy://gift/G012-3456-789A-BCDE', 'cindy://gift/g012-3456-789a-bcde/', 'xdt-maker://gift/G0123456789ABCDE?from=web']) {
      expect(parseDeepLink(link)).toEqual({ type: 'gift-card', code });
    }
  });
  it('ignores links that do not carry a complete redeem code', () => {
    for (const link of ['cindy://gift/', 'cindy://gift/G012-3456-789A-BCD', 'cindy://gift/G012-3456-789A-BCDU', 'cindy://gift/%E0%A4%A']) {
      expect(parseDeepLink(link)).toBeNull();
    }
  });
});

describe('chat invitation handoff', () => {
  const token = 'synthetic-invitation-'.padEnd(43, 'a');
  const link = `cindy://chat-invite/${token}`;
  it('keeps the invitation for the main frame when secondary windows or subframes try to take it', () => {
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(link, 'open-url');
    const sender = { mainFrame: {} } as BrowserWindow['webContents'];
    const secondary = { mainFrame: {} } as BrowserWindow['webContents'];
    const event = { sender, senderFrame: sender.mainFrame };
    expect(takePendingDeepLinkFromRenderer(event)).toBeNull();
    const isDestroyed = vi.fn(() => false);
    setDeepLinkMainWindow({ isDestroyed, webContents: sender } as unknown as BrowserWindow);
    expect(takePendingDeepLinkFromRenderer({ sender: secondary, senderFrame: secondary.mainFrame })).toBeNull();
    expect(takePendingDeepLinkFromRenderer({ sender, senderFrame: secondary.mainFrame })).toBeNull();
    expect(takePendingDeepLinkFromRenderer({ sender, senderFrame: null })).toBeNull();
    isDestroyed.mockReturnValue(true);
    expect(takePendingDeepLinkFromRenderer(event)).toBeNull();
    isDestroyed.mockReturnValue(false);
    expect(takePendingDeepLinkFromRenderer(event)).toEqual({ type: 'chat-invite', token });
    expect(takePendingDeepLinkFromRenderer(event)).toBeNull();
    setDeepLinkMainWindow(null);
  });
  it('recognizes the existing generated link and rejects ambiguous targets', () => {
    expect(parseDeepLink(link)).toEqual({ type: 'chat-invite', token });
    expect(parseDeepLink(link.replace('cindy:', 'xdt-maker:'))).toEqual({ type: 'chat-invite', token });
    for (const value of [link + '/extra', link + '?token=other', link + '#secret', link + 'a', link.slice(0, -1), 'cindy://chat-invite/']) {
      expect(parseDeepLink(value)).toEqual({ type: 'chat-invite-malformed' });
    }
    expect(parseDeepLink('cindy://chat-invite')).toBeNull();
    expect(parseDeepLink('cindy://public-group/cindy-feedback')).toEqual({ type: 'public-group', address: 'cindy-feedback' });
    for (const value of ['cindy://public-group/Bad_Name', 'cindy://public-group/cindy/x', 'cindy://public-group/']) {
      expect(parseDeepLink(value)).toEqual({ type: 'chat-invite-malformed' });
    }
  });
  it('queues one malformed-link notice behind valid invitations without logging the link', () => {
    setDeepLinkMainWindow(null);
    const damaged = link.slice(0, -3);
    handleIncomingDeepLink(damaged, 'open-url');
    handleIncomingDeepLink(link, 'open-url');
    handleIncomingDeepLink(damaged + 'x', 'second-instance');
    handleIncomingDeepLink('cindy://session/ordinary-task', 'open-url');
    expect(takePendingDeepLink()).toEqual({ type: 'chat-invite-malformed' });
    expect(takePendingDeepLink()).toEqual({ type: 'chat-invite', token });
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'ordinary-task' });
    expect(takePendingDeepLink()).toBeNull();
    expect(JSON.stringify(Object.values(logs).map(log => log.mock.calls))).not.toContain(damaged.slice('cindy://chat-invite/'.length));
  });
  it.each(['open-url', 'cold-start-argv', 'second-instance'])('retains %s through login focus and unrelated navigation', source => {
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(link, source);
    handleIncomingDeepLink(link, source);
    handleIncomingDeepLink('cindy://focus/desktop-login', 'open-url');
    handleIncomingDeepLink('cindy://session/ordinary-task', source);
    expect(takePendingDeepLink()).toEqual({ type: 'chat-invite', token });
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'ordinary-task' });
    expect(takePendingDeepLink()).toBeNull();
    expect(JSON.stringify(Object.values(logs).map(log => log.mock.calls))).not.toContain(token);
  });
  it('retains invitations while a loaded login page has no consumer, and redacts all argv copies', () => {
    const send = vi.fn();
    setDeepLinkMainWindow({ isDestroyed: () => false, isMinimized: () => false,
      isVisible: () => true, isAlwaysOnTop: () => true, setAlwaysOnTop: vi.fn(), moveTop: vi.fn(), focus: vi.fn(),
      webContents: { isLoading: () => false, send } } as unknown as BrowserWindow);
    handleIncomingDeepLink(link, 'open-url');
    expect(send).toHaveBeenCalledWith('deep-link:navigate', { type: 'chat-invite', token });
    expect(takePendingDeepLink()).toEqual({ type: 'chat-invite', token });
    expect(takePendingDeepLink()).toBeNull();
    const argv = ['cindy.exe', link, 'cindy://chat-invite/invalid-secret'];
    expect(findDeepLinkInArgv(['cindy.exe', link])).toBe(link);
    redactConsumedDeepLinkInArgv(argv);
    expect(argv).toEqual(['cindy.exe', 'cindy://consumed', 'cindy://consumed']);
    setDeepLinkMainWindow(null);
  });
});

describe('shared device invitation handoff', () => {
  it('validates the receipt kind, notifies a running window, and redacts buffered links', () => {
    const receipt = { v: 2, kind: 'device-share', invitation: 'A'.repeat(43), networkId: 'network', rootPublicKey: 'B'.repeat(42) + 'A',
      resourceId: 'device-share-id', hostDeviceId: 'host', region: 'cn' };
    const token = 'an2.' + Buffer.from(JSON.stringify(receipt)).toString('base64url');
    const link = 'cindy://device-share/join?invitation=' + token + '&server=https%3A%2F%2Frelay.example.test';
    const send = vi.fn();
    setDeepLinkMainWindow({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      show: vi.fn(), focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(), webContents: { isLoading: () => false, send } } as never);
    try {
      handleIncomingDeepLink(link, 'test');
      expect(send).toHaveBeenCalledWith('deep-link:navigate', { type: 'device-share-join', link });
      expect(takePendingDeepLink()).toEqual({ type: 'device-share-join', link });
      expect(takePendingDeepLink()).toBeNull();
      expect(parseDeepLink(link.replace('device-share/', 'shared-task/'))).toBeNull();
      expect(parseDeepLink(link + '&server=https://invalid.example')).toBeNull();
      expect(JSON.stringify(Object.values(logs).map(log => log.mock.calls))).not.toContain(token);
      const argv = ['cindy.exe', link, 'cindy://device-share/join?invitation=bad'];
      redactConsumedDeepLinkInArgv(argv, link);
      expect(argv).toEqual(['cindy.exe', 'cindy://consumed', 'cindy://consumed']);
    } finally {
      setDeepLinkMainWindow(null);
    }
  });
});

describe('shared task invitation handoff', () => {
  it('buffers until the authenticated renderer takes it, without logging the secret', () => {
    const invitation = 'A'.repeat(43);
    const url = 'cindy://shared-task/join?invitation=' + invitation + '&server=https%3A%2F%2Frelay.example.test';
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(url, 'test');
    expect(takePendingDeepLink()).toEqual({ type: 'shared-task-join', invitation, server: 'https://relay.example.test' });
    expect(takePendingDeepLink()).toBeNull();
    expect(JSON.stringify(Object.values(logs).map(log => log.mock.calls))).not.toContain(invitation);
    const argv = ['cindy.exe', url, 'cindy://shared-task/join?invitation=invalid-secret'];
    redactConsumedDeepLinkInArgv(argv, url);
    expect(argv.join(' ')).not.toContain(invitation);
    expect(argv.join(' ')).not.toContain('invalid-secret');
  });
  it('rejects malformed and duplicate invitation fields', () => {
    const url = 'cindy://shared-task/join?invitation=' + 'A'.repeat(43) + '&server=https%3A%2F%2Frelay.example.test';
    expect(parseDeepLink(url + '&invitation=' + 'B'.repeat(43))).toBeNull();
    expect(parseDeepLink(url.replace('https%3A%2F%2Frelay.example.test', 'javascript%3Aalert(1)'))).toBeNull();
  });
});

describe('user-initiated main-window focus', () => {
  it.each([false, true])('routes Windows tray links once with main frame loading=%s', mainLoading => {
    const win = {
      isDestroyed: () => false, isVisible: () => false, isMinimized: () => true,
      show: vi.fn(), restore: vi.fn(), focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => true, isLoadingMainFrame: () => mainLoading, send: vi.fn() },
    };
    setDeepLinkMainWindow(win as unknown as BrowserWindow);
    signInToMainLayout();
    try {
      const action = resolveDesktopLaunchAction([
        'C:\\Program Files\\Cindy\\Cindy.exe', '--', 'cindy://session/task-1?device=pc&message=m%20%26%202',
      ]);
      if (action?.type !== 'deep-link') throw new Error('Expected a deep link');
      handleIncomingDeepLink(action.url, 'second-instance');
      const target = { type: 'session', id: 'task-1', deviceId: 'pc', messageClientId: 'm & 2' };
      expect(win.show).toHaveBeenCalledOnce();
      expect(win.restore).toHaveBeenCalledOnce();
      expect(win.focus).toHaveBeenCalledOnce();
      if (mainLoading) {
        expect(win.webContents.send).not.toHaveBeenCalled();
        expect(takePendingDeepLink()).toEqual(target);
      } else {
        expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate', target);
      }
      expect(takePendingDeepLink()).toBeNull();
    } finally {
      setDeepLinkMainWindow(null);
      takePendingDeepLink();
    }
  });

  it('activates and raises the target window before focusing on Windows', () => {
    const calls: string[] = [];
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => true,
      show: vi.fn(() => calls.push('show')),
      restore: vi.fn(() => calls.push('restore')),
      moveTop: vi.fn(() => calls.push('moveTop')),
      focus: vi.fn(() => calls.push('window.focus')),
    };
    vi.mocked(app.focus).mockImplementation(() => calls.push('app.focus'));
    setDeepLinkMainWindow(mainWindow as unknown as BrowserWindow);

    expect(focusMainWindow('win32')).toBe(true);

    expect(calls).toEqual(['show', 'restore', 'app.focus', 'moveTop', 'window.focus']);
    vi.mocked(app.focus).mockReset();
    setDeepLinkMainWindow(null);
  });

  it('activates macOS app first, restores before showing, raises, and focuses the window', () => {
    const calls: string[] = [];
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => true,
      isAlwaysOnTop: () => false,
      show: vi.fn(() => calls.push('show')),
      restore: vi.fn(() => calls.push('restore')),
      setAlwaysOnTop: vi.fn((flag: boolean) => calls.push(`alwaysOnTop:${flag}`)),
      moveTop: vi.fn(() => calls.push('moveTop')),
      focus: vi.fn(() => calls.push('window.focus')),
    };
    vi.mocked(app.focus).mockImplementation((options?: { steal?: boolean }) => {
      calls.push(`app.focus:${options?.steal ? 'steal' : 'normal'}`);
    });
    setDeepLinkMainWindow(mainWindow as unknown as BrowserWindow);

    expect(focusMainWindow('darwin')).toBe(true);

    expect(calls).toEqual([
      'app.focus:steal',
      'restore',
      'show',
      'alwaysOnTop:true',
      'moveTop',
      'window.focus',
      'alwaysOnTop:false',
    ]);
    vi.mocked(app.focus).mockReset();
    setDeepLinkMainWindow(null);
  });

  it('raises an already-visible occluded macOS window without clearing pre-existing alwaysOnTop', () => {
    const calls: string[] = [];
    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isAlwaysOnTop: () => true,
      setAlwaysOnTop: vi.fn((flag: boolean) => calls.push(`alwaysOnTop:${flag}`)),
      moveTop: vi.fn(() => calls.push('moveTop')),
      focus: vi.fn(() => calls.push('window.focus')),
    };
    vi.mocked(app.focus).mockImplementation((options?: { steal?: boolean }) => {
      calls.push(`app.focus:${options?.steal ? 'steal' : 'normal'}`);
    });

    expect(focusAppWindow(win as unknown as BrowserWindow, 'darwin')).toBe(true);

    expect(calls).toEqual(['app.focus:steal', 'moveTop', 'window.focus']);
    expect(win.setAlwaysOnTop).not.toHaveBeenCalled();
    vi.mocked(app.focus).mockReset();
  });

  it('cancels a pending macOS fullscreen close hide when Dock activation refocuses the window', () => {
    const listeners = new Map<string, Set<() => void>>();
    let visible = true;
    let fullscreen = true;
    let leaveFullscreen = () => {};
    const win = {
      isDestroyed: () => false,
      isVisible: () => visible,
      isMinimized: () => false,
      isFullScreen: () => fullscreen,
      isAlwaysOnTop: () => false,
      hide: vi.fn(() => {
        visible = false;
      }),
      show: vi.fn(() => {
        visible = true;
      }),
      restore: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      moveTop: vi.fn(),
      focus: vi.fn(),
      setFullScreen: vi.fn((flag: boolean) => {
        fullscreen = flag;
      }),
      once(event: 'leave-full-screen' | 'show' | 'focus' | 'closed', listener: () => void) {
        if (event === 'leave-full-screen') leaveFullscreen = listener;
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
      },
      removeListener(event: string, listener: () => void) {
        listeners.get(event)?.delete(listener);
      },
    };
    hideWindowAfterLeavingFullscreen(win);
    expect(fullscreen).toBe(false);

    expect(focusAppWindow(win as unknown as BrowserWindow, 'darwin')).toBe(true);
    leaveFullscreen();

    expect(visible).toBe(true);
    expect(win.hide).not.toHaveBeenCalled();
  });
});

describe('resolveDockActivationTarget', () => {
  type FakeWin = {
    id: string;
    destroyed: boolean;
    visible: boolean;
    minimized: boolean;
    content: boolean;
    prewarmed?: boolean;
    isDestroyed(): boolean;
    isVisible(): boolean;
    isMinimized(): boolean;
  };
  const makeWin = (
    id: string,
    opts: Partial<Pick<FakeWin, 'destroyed' | 'visible' | 'minimized' | 'content' | 'prewarmed'>> = {},
  ): FakeWin => ({
    id,
    destroyed: opts.destroyed ?? false,
    visible: opts.visible ?? true,
    minimized: opts.minimized ?? false,
    content: opts.content ?? true,
    prewarmed: opts.prewarmed ?? false,
    isDestroyed() {
      return this.destroyed;
    },
    isVisible() {
      return this.visible;
    },
    isMinimized() {
      return this.minimized;
    },
  });

  const resolve = (input: {
    mainWindow: FakeWin | null;
    lastFocusedContentWindow?: FakeWin | null;
    liveWindows?: FakeWin[];
  }) =>
    resolveDockActivationTarget({
      mainWindow: input.mainWindow,
      lastFocusedContentWindow: input.lastFocusedContentWindow ?? null,
      liveWindows: input.liveWindows ?? (input.mainWindow ? [input.mainWindow] : []),
      isAppContentWindow: (win) => win.content,
      isPrewarmedSecondaryWindow: (win) => Boolean(win.prewarmed),
    });

  it('prefers the last focused visible content window when multiple windows are open', () => {
    const main = makeWin('main');
    const secondary = makeWin('secondary');
    expect(resolve({
      mainWindow: main,
      lastFocusedContentWindow: secondary,
      liveWindows: [main, secondary],
    })).toBe(secondary);
  });

  it('raises a visible secondary window instead of reopening a hidden main window', () => {
    const main = makeWin('main', { visible: false });
    const secondary = makeWin('secondary', { visible: true });
    const spare = makeWin('spare', { visible: true, prewarmed: true });
    const overlay = makeWin('overlay', { visible: true, content: false });
    expect(resolve({
      mainWindow: main,
      lastFocusedContentWindow: null,
      liveWindows: [main, spare, overlay, secondary],
    })).toBe(secondary);
  });

  it('falls back to the main window when it is hidden, minimized, or other content windows are closed', () => {
    const hiddenMain = makeWin('main', { visible: false });
    const spare = makeWin('spare', { visible: true, prewarmed: true });
    expect(resolve({
      mainWindow: hiddenMain,
      lastFocusedContentWindow: makeWin('closed', { destroyed: true }),
      liveWindows: [hiddenMain, spare],
    })).toBe(hiddenMain);

    const minimizedMain = makeWin('main', { visible: false, minimized: true });
    const minimizedSecondary = makeWin('secondary', { visible: false, minimized: true });
    expect(resolve({
      mainWindow: minimizedMain,
      lastFocusedContentWindow: minimizedSecondary,
      liveWindows: [minimizedMain, minimizedSecondary],
    })).toBe(minimizedMain);
  });

  it('returns null when the main window is destroyed and no visible content window remains', () => {
    const destroyedMain = makeWin('main', { destroyed: true });
    const hiddenSecondary = makeWin('secondary', { visible: false });
    expect(resolve({
      mainWindow: destroyedMain,
      lastFocusedContentWindow: destroyedMain,
      liveWindows: [hiddenSecondary],
    })).toBeNull();
  });
});

describe('internal main-window navigation', () => {
  describe('plugin details from a detached group topic', () => {
    const plugin = { type: 'plugin', pluginId: 'c' + '7'.repeat(24) } as const;
    const generation = owner.generation;

    function readyWindow(send = vi.fn()) {
      return {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, isLoading: () => false, send },
      } as unknown as BrowserWindow;
    }

    afterEach(() => {
      takePendingDeepLink();
      setDeepLinkMainWindow(null);
      owner.generation = generation;
    });

    it('makes the plugin available exactly once when the main layout receives the wake-up', () => {
      const send = vi.fn(() => mountMainLayout());
      const main = readyWindow(send);
      setDeepLinkMainWindow(main);
      expect(sendWindowDeepLink(main, plugin)).toBe(true);
      expect(send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate', plugin);
      expect(send).toHaveReturnedWith(plugin);
      expect(mountMainLayout()).toBeNull();
    });

    it('drops a plugin request if the account changes before the main layout pulls it', () => {
      const main = readyWindow();
      setDeepLinkMainWindow(main);
      expect(sendWindowDeepLink(main, plugin)).toBe(true);
      owner.generation++;
      expect(mountMainLayout()).toBeNull();
    });

    it('leaves an unrelated pending navigation intact', () => {
      openMainWindowSession('pending-task');
      const main = readyWindow();
      setDeepLinkMainWindow(main);
      expect(sendWindowDeepLink(main, plugin)).toBe(false);
      expect(main.webContents.send).not.toHaveBeenCalled();
      expect(mountMainLayout()).toEqual({ type: 'session', id: 'pending-task' });
    });

    it('keeps ordinary window navigation direct and out of the main queue', () => {
      const main = readyWindow();
      setDeepLinkMainWindow(main);
      const message = { type: 'chat-message', groupId: 'group', messageId: 'message' } as const;
      expect(sendWindowDeepLink(main, message)).toBe(true);
      expect(main.webContents.send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate', message);
      expect(mountMainLayout()).toBeNull();
    });
  });

  it('drops a pending App settings link when the data owner changes', () => {
    const link = parseMcpAppCindyLink('cindy://settings-link/providers?device=test-device');
    expect(link).not.toBeNull();
    const generation = owner.generation;
    setDeepLinkMainWindow(null);
    try {
      openMcpAppCindyLink(link!);
      expect(takePendingDeepLink()).toEqual(link?.target);
      openMcpAppCindyLink(link!);
      owner.generation++;
      expect(takePendingDeepLink()).toBeNull();
    } finally {
      takePendingDeepLink();
      owner.generation = generation;
    }
  });
  it.each([
    { visible: true, minimized: false, loading: false },
    { visible: false, minimized: false, loading: false },
    { visible: true, minimized: true, loading: true },
  ])('keeps background task navigation passive (%j)', ({ visible, minimized, loading }) => {
    const win = {
      isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
      show: vi.fn(), restore: vi.fn(), focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => loading, send: vi.fn() },
    };
    vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(null);
    vi.mocked(app.focus).mockClear();
    setDeepLinkMainWindow(win as unknown as BrowserWindow);
    try {
      openMainWindowSession('background-task', { focus: 'if-active' });
      const payload = { type: 'session', id: 'background-task' };
      if (loading) expect(takePendingDeepLink()).toEqual(payload);
      else expect(win.webContents.send).toHaveBeenCalledWith('deep-link:navigate', payload);
      for (const effect of [win.show, win.restore, win.focus, win.moveTop, win.setAlwaysOnTop, app.focus]) {
        expect(effect).not.toHaveBeenCalled();
      }
    } finally {
      takePendingDeepLink();
      setDeepLinkMainWindow(null);
    }
  });

  it('shows a plugin engine in the ready main window and drops the request when there is none', () => {
    const win = {
      isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      show: vi.fn(), restore: vi.fn(), focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: vi.fn(() => false), send: vi.fn() },
    };
    try {
      expect(openMainWindowPluginEngineSettings('agy-plugin:agy')).toBe(false);
      setDeepLinkMainWindow(win as unknown as BrowserWindow);
      expect(openMainWindowPluginEngineSettings('agy-plugin:agy')).toBe(true);
      expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate',
        { type: 'plugin-engine-settings', engineKey: 'agy-plugin:agy' });
      win.webContents.isLoading.mockReturnValue(true);
      expect(openMainWindowPluginEngineSettings('agy-plugin:agy')).toBe(false);
      expect(win.webContents.send).toHaveBeenCalledOnce();
      expect(takePendingDeepLink()).toBeNull();
    } finally {
      takePendingDeepLink();
      setDeepLinkMainWindow(null);
    }
  });

  it('still brings the main task forward when Cindy already has an active window', () => {
    const win = {
      isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => false, send: vi.fn() },
    };
    vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(win as unknown as BrowserWindow);
    setDeepLinkMainWindow(win as unknown as BrowserWindow);
    try {
      openMainWindowSession('foreground-task', { focus: 'if-active' });
      expect(win.focus).toHaveBeenCalledOnce();
      expect(win.webContents.send).toHaveBeenCalledWith('deep-link:navigate', { type: 'session', id: 'foreground-task' });
    } finally {
      vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(null);
      setDeepLinkMainWindow(null);
    }
  });

  it.each(['providers', 'device-management'] as const)('focuses the main window and routes %s', (tab) => {
    const send = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => true,
      show: vi.fn(),
      restore: vi.fn(),
      moveTop: vi.fn(),
      focus: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      webContents: {
        isLoading: () => false,
        send,
      },
    };
    setDeepLinkMainWindow(mainWindow as unknown as BrowserWindow);
    signInToMainLayout();

    if (tab === 'device-management') openMainWindowDeviceManagement();
    else openMainWindowVoiceSettings(tab);

    expect(mainWindow.show).toHaveBeenCalledOnce();
    expect(mainWindow.restore).toHaveBeenCalledOnce();
    expect(mainWindow.focus).toHaveBeenCalledOnce();
    if (process.platform === 'win32') {
      expect(mainWindow.moveTop).toHaveBeenCalledOnce();
      expect(mainWindow.setAlwaysOnTop).not.toHaveBeenCalled();
    } else {
      expect(mainWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(1, true);
      expect(mainWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(2, false);
    }
    expect(send).toHaveBeenCalledWith(
      'deep-link:navigate',
      tab === 'device-management' ? { type: 'device-management' } : { type: 'settings', tab },
    );
    setDeepLinkMainWindow(null);
  });
});

describe('parseDeepLink', () => {
  it('parses session payload', () => {
    expect(parseDeepLink('xdt-maker://session/abc-123')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
  });

  it('never derives an Agent Island click id from an external link', () => {
    expect(parseDeepLink('cindy://session/abc-123?islandEntryId=1')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
  });

  it('parses project payload with URL-encoded workingDir', () => {
    const encoded = encodeURIComponent('C:\\Some Path\\proj');
    expect(parseDeepLink(`xdt-maker://project/${encoded}`)).toEqual({
      type: 'project',
      workingDir: 'C:\\Some Path\\proj',
    });
  });

  it('builds project links with RFC 3986 strict encoding and round-trips (review P2)', () => {
    const link = buildProjectDeepLink("/tmp/foo (copy)'s*!");
    expect(link).not.toMatch(/[!'()*]/);
    expect(parseDeepLink(link)).toEqual({
      type: 'project',
      workingDir: "/tmp/foo (copy)'s*!",
    });
  });

  it('returns null for non-xdt-maker schemes', () => {
    expect(parseDeepLink('https://example.com')).toBeNull();
    expect(parseDeepLink('')).toBeNull();
  });

  it('returns null for unknown type', () => {
    expect(parseDeepLink('xdt-maker://unknown/x')).toBeNull();
  });

  it('returns null when value is empty', () => {
    expect(parseDeepLink('xdt-maker://session/')).toBeNull();
  });

  it('parses session payload with message anchor', () => {
    expect(parseDeepLink('xdt-maker://session/abc-123?message=client-9')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client-9',
    });
    expect(parseDeepLink(buildSessionMessageDeepLink('abc-123', 'client/9'))).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client/9',
    });
  });

  it('preserves the owning device and message anchor when routing an external click', () => {
    expect(parseDeepLink(buildSessionDeepLink('abc-123', { deviceId: 'dev-1' }))).toEqual({
      type: 'session',
      id: 'abc-123',
      deviceId: 'dev-1',
    });
    expect(
      parseDeepLink(buildSessionMessageDeepLink('abc-123', 'm1', { deviceId: 'dev-1' })),
    ).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'm1',
      deviceId: 'dev-1',
    });
  });

  it('ignores empty or malformed message anchor but keeps session id', () => {
    expect(parseDeepLink('xdt-maker://session/abc-123?message=')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    expect(parseDeepLink('xdt-maker://session/abc-123?message=%E4%ZZ')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    expect(parseDeepLink('xdt-maker://session/abc-123?foo=bar&message=m1')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'm1',
    });
  });

  it('keeps project query-stripping behavior unchanged', () => {
    expect(parseDeepLink('xdt-maker://project/dir?message=x')).toEqual({
      type: 'project',
      workingDir: 'dir',
    });
  });

  it('parses focus payload regardless of source value', () => {
    expect(parseDeepLink('xdt-maker://focus/google-auth')).toEqual({ type: 'focus' });
    expect(parseDeepLink(buildFocusDeepLink('google-auth'))).toEqual({ type: 'focus' });
  });

  it('returns null for focus without a source value', () => {
    expect(parseDeepLink('xdt-maker://focus/')).toBeNull();
  });

  it('parses plugins payload to the installed list or one plugin detail', () => {
    expect(parseDeepLink('cindy://plugins')).toEqual({ type: 'installed-plugin' });
    expect(parseDeepLink('cindy://plugins/')).toEqual({ type: 'installed-plugin' });
    expect(parseDeepLink('cindy://plugins/my-browser')).toEqual({ type: 'installed-plugin', ghostId: 'my-browser' });
    expect(parseDeepLink('cindy://plugins/my-browser/?x=1')).toEqual({ type: 'installed-plugin', ghostId: 'my-browser' });
    expect(parseDeepLink('cindy://plugins/My Browser')).toBeNull();
    expect(parseDeepLink('cindy://plugins/..%2Fetc')).toBeNull();
  });

  it('parses settings/builtin-tools as a bare tab and rejects parameters or sub-paths', () => {
    expect(parseDeepLink('cindy://settings/builtin-tools')).toEqual({ type: 'settings', tab: 'builtin-tools' });
    expect(parseDeepLink('cindy://settings/builtin-tools/')).toEqual({ type: 'settings', tab: 'builtin-tools' });
    expect(parseDeepLink('cindy://settings/builtin-tools?connect=x')).toEqual({ type: 'settings', tab: 'builtin-tools' });
    expect(parseDeepLink('cindy://settings/builtin-tools/computer')).toBeNull();
    expect(parseDeepLink('cindy://settings/general')).toBeNull();
  });

  it('parses settings/im-bot with optional group and app targets and rejects invalid values', () => {
    expect(parseDeepLink('cindy://settings/im-bot')).toEqual({ type: 'settings', tab: 'im-bot' });
    expect(parseDeepLink('cindy://settings/im-bot?group=cindy')).toEqual({ type: 'settings', tab: 'im-bot', imGroup: 'cindy' });
    expect(parseDeepLink('cindy://settings/im-bot?group=cindy&app=feishu')).toEqual({
      type: 'settings',
      tab: 'im-bot',
      imGroup: 'cindy',
      imApp: 'feishu',
    });
    expect(parseDeepLink('cindy://settings/im-bot?app=feishu')).toEqual({
      type: 'settings',
      tab: 'im-bot',
      imApp: 'feishu',
    });
    expect(parseDeepLink('xdt-maker://settings/im-bot/?group=personal')).toEqual({ type: 'settings', tab: 'im-bot', imGroup: 'personal' });
    expect(parseDeepLink('cindy://settings/im-bot?group=admin')).toBeNull();
    expect(parseDeepLink('cindy://settings/im-bot?group=cindy&app=unknown')).toBeNull();
    expect(parseDeepLink('cindy://settings/im-bot?group=cindy&app=')).toBeNull();
    expect(parseDeepLink('cindy://settings/im-bot/feishu')).toBeNull();
  });

  it('parses settings/providers payload with and without a connect target', () => {
    expect(parseDeepLink('cindy://settings/providers')).toEqual({
      type: 'settings',
      tab: 'providers',
    });
    expect(parseDeepLink('cindy://settings/providers/')).toEqual({
      type: 'settings',
      tab: 'providers',
    });
    expect(parseDeepLink('cindy://settings/providers?connect=openrouter')).toEqual({
      type: 'settings',
      tab: 'providers',
      connect: 'openrouter',
    });
    expect(parseDeepLink('cindy://settings/providers?foo=bar&connect=Vendor_2')).toEqual({
      type: 'settings',
      tab: 'providers',
      connect: 'Vendor_2',
    });
    expect(parseDeepLink('xdt-maker://settings/providers?connect=deepseek')).toEqual({
      type: 'settings',
      tab: 'providers',
      connect: 'deepseek',
    });
  });

  it('rejects settings deep links outside the providers tab', () => {
    expect(parseDeepLink('cindy://settings/voice-input')).toBeNull();
    expect(parseDeepLink('cindy://settings/anything-else')).toBeNull();
    expect(parseDeepLink('cindy://settings/providers/anything-else')).toBeNull();
    expect(parseDeepLink('cindy://settings/')).toBeNull();
  });

  it('rejects settings deep links whose connect value fails the shared id whitelist', () => {
    expect(parseDeepLink('cindy://settings/providers?connect=')).toBeNull();
    expect(parseDeepLink('cindy://settings/providers?connect=a.b')).toBeNull();
    expect(parseDeepLink('cindy://settings/providers?connect=a%20b')).toBeNull();
    expect(parseDeepLink('cindy://settings/providers?connect=%3Cscript%3E')).toBeNull();
    expect(parseDeepLink('cindy://settings/providers?connect=%E4%ZZ')).toBeNull();
    expect(
      parseDeepLink(`cindy://settings/providers?connect=${'a'.repeat(129)}`),
    ).toBeNull();
  });
});

describe('dual scheme (cindy primary + legacy xdt-maker)', () => {
  it('parses primary-scheme cindy:// links for every payload type', () => {
    expect(parseDeepLink('cindy://session/abc-123')).toEqual({
      type: 'session',
      id: 'abc-123',
    });
    expect(parseDeepLink('cindy://session/abc-123?message=client-9')).toEqual({
      type: 'session',
      id: 'abc-123',
      messageClientId: 'client-9',
    });
    expect(parseDeepLink(`cindy://project/${encodeURIComponent('C:\\Some Path\\proj')}`)).toEqual({
      type: 'project',
      workingDir: 'C:\\Some Path\\proj',
    });
    expect(parseDeepLink('cindy://focus/google-auth')).toEqual({ type: 'focus' });
    expect(parseDeepLink('cindy://unknown/x')).toBeNull();
    expect(parseDeepLink('cindy://session/')).toBeNull();
  });

  it.each(['cindy', 'xdt-maker'] as const)(
    'parses %s provider imports into an opaque Main-only draft id',
    (scheme) => {
      const result = parseDeepLink(providerImportUrl(scheme));
      expect(result).toEqual({
        type: 'provider-import',
        importId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
      expect(JSON.stringify(result)).not.toContain('sk-must-stay-in-main');
    },
  );

  it('retains the original task host and reply anchor while the main renderer is unavailable', () => {
    setDeepLinkMainWindow(null);
    openMainWindowSession('original', { deviceId: 'studio', messageClientId: 'reply', islandEntryId: 'entry' });
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'original', deviceId: 'studio', messageClientId: 'reply', islandEntryId: 'entry' });
    expect(takePendingDeepLink()).toBeNull();
  });

  it('drops an old owner notification from the pending queue without dropping later external links', () => {
    setDeepLinkMainWindow(null);
    openMainWindowSession('account-a-task', { deviceId: 'studio', messageClientId: 'reply' });
    owner.generation += 1;
    expect(takePendingDeepLink()).toBeNull();
    handleIncomingDeepLink('cindy://session/external-task', 'open-url');
    owner.generation += 1;
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'external-task' });
  });

  it('drops a buffered native package wizard after its owner changes', () => {
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
    handleIncomingShareFile('/fixture/task.cshare', 'host-tool', { ownerScopeKey: String(owner.generation) });
    owner.generation += 1;
    expect(takePendingDeepLink()).toBeNull();
  });

  it('buffers only the opaque provider import id during cold start', () => {
    setDeepLinkMainWindow(null);
    handleIncomingDeepLink(providerImportUrl('cindy'), 'test');

    const pending = takePendingDeepLink();
    expect(pending).toEqual({
      type: 'provider-import',
      importId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(JSON.stringify(pending)).not.toContain('sk-must-stay-in-main');
    expect(takePendingDeepLink()).toBeNull();
  });

  it('retains an import on a loaded login page until MainLayout takes it, only once', () => {
    const send = vi.fn();
    const win = {
      isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => false, send },
    };
    setDeepLinkMainWindow(win as unknown as BrowserWindow);
    try {
      handleIncomingDeepLink(providerImportUrl('cindy'), 'test');
      const first = send.mock.calls[0]![1];
      handleIncomingDeepLink(providerImportUrl('xdt-maker'), 'test');
      const last = send.mock.calls[1]![1];
      expect(() => previewProviderImport(first.importId, { dataOwnerId: null, generation: 0 }, [])).toThrow();
      expect(takePendingDeepLink()).toEqual(last);
      expect(takePendingDeepLink()).toBeNull();
      expect(JSON.stringify(send.mock.calls)).not.toContain('sk-must-stay-in-main');
    } finally {
      setDeepLinkMainWindow(null);
    }
  });

  it('rejects malformed provider import paths and repeated parameters', () => {
    const valid = providerImportUrl('cindy');
    expect(parseDeepLink(valid.replace('provider/import', 'providers/import'))).toBeNull();
    expect(parseDeepLink(`${valid}&data=duplicate`)).toBeNull();
  });

  it('generates all builders with the primary cindy:// scheme', () => {
    expect(DEEP_LINK_PROTOCOL).toBe('cindy');
    expect(buildSessionDeepLink('abc-123')).toBe('cindy://session/abc-123');
    expect(buildSessionMessageDeepLink('abc-123', 'm1')).toBe(
      'cindy://session/abc-123?message=m1',
    );
    expect(buildProjectDeepLink('/tmp/x')).toBe('cindy://project/%2Ftmp%2Fx');
    expect(buildFocusDeepLink('google-auth')).toBe('cindy://focus/google-auth');
  });
});

describe('links clicked before the main layout is available', () => {
  const links = [
    { url: 'cindy://session/task?device=pc&message=reply', target: { type: 'session', id: 'task', deviceId: 'pc', messageClientId: 'reply' } },
    { url: 'cindy://project/%2Ffixture', target: { type: 'project', workingDir: '/fixture' } },
    { url: 'cindy://settings/providers', target: { type: 'settings', tab: 'providers' } },
  ];
  const openWindow = () => {
    const win = {
      isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      show: vi.fn(), restore: vi.fn(), focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => false, send: vi.fn() },
    };
    setDeepLinkMainWindow(win as unknown as BrowserWindow);
    return win;
  };
  afterEach(() => {
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
  });

  it.each(links)('holds $url until the main layout takes it, then sends later links directly', ({ url, target }) => {
    const win = openWindow();
    handleIncomingDeepLink(url, 'open-url');
    expect(win.focus).toHaveBeenCalledOnce();
    commitVolatileAppSession('cloud', 'fixture-owner');
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(mountMainLayout()).toEqual(target);
    expect(mountMainLayout()).toBeNull();
    handleIncomingDeepLink(url, 'open-url');
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate', target);
    expect(takePendingDeepLink()).toBeNull();
  });

  it('holds a link after an account switch until the new main layout takes it', () => {
    const win = openWindow();
    signInToMainLayout();
    commitVolatileAppSession('cloud', 'another-owner');
    handleIncomingDeepLink('cindy://session/task', 'open-url');
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(mountMainLayout()).toEqual({ type: 'session', id: 'task' });
  });

  it('holds a link for a reopened window until its main layout takes it', () => {
    openWindow();
    signInToMainLayout();
    setDeepLinkMainWindow(null);
    const win = openWindow();
    handleIncomingDeepLink('cindy://session/task', 'open-url');
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(mountMainLayout()).toEqual({ type: 'session', id: 'task' });
    setDeepLinkMainWindow(getDeepLinkMainWindow());
    handleIncomingDeepLink('cindy://session/next', 'open-url');
    expect(win.webContents.send).toHaveBeenCalledOnce();
  });

  it('sends links directly after a token refresh for the same account', () => {
    const win = openWindow();
    signInToMainLayout();
    commitVolatileAppSession('cloud', 'fixture-owner', true);
    handleIncomingDeepLink('cindy://session/task', 'open-url');
    expect(win.webContents.send).toHaveBeenCalledOnce();
    expect(takePendingDeepLink()).toBeNull();
  });

  it('sends links directly when the main layout belongs to a Host in local mode', () => {
    const win = openWindow();
    mountMainLayout();
    expect(getActiveAppSession().mode).toBe('signed-out');
    handleIncomingDeepLink('cindy://session/task', 'open-url');
    expect(win.webContents.send).toHaveBeenCalledOnce();
    expect(takePendingDeepLink()).toBeNull();
  });

  it('cancels an older provider import, keeps the last link and ignores focus requests', () => {
    const win = openWindow();
    handleIncomingDeepLink(providerImportUrl('cindy'), 'open-url');
    const { importId } = win.webContents.send.mock.calls[0]![1];
    expect(previewProviderImport(importId, { dataOwnerId: null, generation: 0 }, []).name).toBe('Deep Link Import');
    handleIncomingDeepLink('cindy://session/first', 'open-url');
    expect(() => previewProviderImport(importId, { dataOwnerId: null, generation: 0 }, [])).toThrow();
    handleIncomingDeepLink('cindy://session/last', 'open-url');
    handleIncomingDeepLink('cindy://focus/desktop-login', 'open-url');
    commitVolatileAppSession('cloud', 'fixture-owner');
    expect(mountMainLayout()).toEqual({ type: 'session', id: 'last' });
    expect(mountMainLayout()).toBeNull();
    expect(win.webContents.send).toHaveBeenCalledOnce();
  });

  it('does not let an account-bound task notification replace the clicked link', () => {
    const win = openWindow();
    handleIncomingDeepLink('cindy://session/clicked', 'open-url');
    openMainWindowSession('notified', { islandEntryId: 'entry' });
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate',
      { type: 'session', id: 'notified', islandEntryId: 'entry' });
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'clicked' });
  });
});

describe('Windows protocol activation', () => {
  afterEach(() => {
    setDeepLinkMainWindow(null);
    takePendingDeepLink();
  });

  it.each(['cindy://', 'Cindy://', 'CINDY://focus/ghost-oauth', 'Cindy://session/Task-A?device=PC&message=M%202'])(
    'activates a hidden elevated primary via the fallback alone for %s', url => {
      const win = {
        isDestroyed: () => false, isVisible: () => false, isMinimized: () => true,
        show: vi.fn(), restore: vi.fn(), focus: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
        webContents: { isLoading: () => false, send: vi.fn() },
      };
      setDeepLinkMainWindow(win as unknown as BrowserWindow);
      signInToMainLayout();
      let receive: (message: string) => void;
      const makeHandoff = (elevated: boolean) => createWindowsDeepLinkHandoff({
        lockScopeDir: 'C:/fixture/profile',
        native: {
          isProcessElevated: () => elevated,
          startDeepLinkServer: (_, callback) => { receive = callback; return { close: vi.fn() }; },
          sendDeepLink: (_, message) => { receive(message); return true; },
        },
        isDeepLink: value => findDeepLinkInArgv([value]) !== null,
        dispatch: handleIncomingDeepLink,
        onFailure: stage => { throw new Error(stage); },
      });
      const primary = makeHandoff(true);
      primary.start();
      const argv = ['Cindy.exe', url];
      const startup = findDeepLinkInArgv(argv);
      const data = deepLinkRequestData();
      expect(startup && makeHandoff(false).forward(startup, data)).toBe(true);
      expect(win.show).toHaveBeenCalledOnce();
      expect(win.restore).toHaveBeenCalledOnce();
      expect(win.focus).toHaveBeenCalledOnce();
      if (process.platform === 'win32') expect(win.moveTop).toHaveBeenCalledOnce();
      primary.dispatch(url, data, 'second-instance');
      expect(win.focus).toHaveBeenCalledOnce();
      if (url.includes('/session/')) {
        expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith('deep-link:navigate',
          { type: 'session', id: 'Task-A', deviceId: 'PC', messageClientId: 'M 2' });
      } else expect(win.webContents.send).not.toHaveBeenCalled();
      expect(takePendingDeepLink()).toBeNull();
      primary.close();
    },
  );

  it('preserves the route and encoded value through argv selection, redaction and cold start', () => {
    const argv = ['Cindy.exe', 'CINDY://ask?prompt=private', 'XdT-MaKeR://session/Task%2FA?device=PC'];
    const action = resolveDesktopLaunchAction(argv);
    if (action?.type !== 'deep-link') throw new Error('Missing launch URL');
    redactConsumedDeepLinkInArgv(argv, action.url);
    expect(argv).toEqual(['Cindy.exe', 'cindy://consumed', 'cindy://consumed']);
    handleIncomingDeepLink(action.url, 'cold-start-argv');
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'Task/A', deviceId: 'PC' });
    expect(takePendingDeepLink()).toBeNull();
  });

  it('does not accept other schemes, embedded arguments or unknown routes', () => {
    expect(findDeepLinkInArgv(['CINDY-MEDIA://x', '--url=Cindy://', 'CindyCN://', 'Cindy:/', 'XDT-MAKER://'])).toBeNull();
    handleIncomingDeepLink('Cindy://SESSION/Task-A', 'second-instance');
    expect(takePendingDeepLink()).toBeNull();
  });
});

describe('findDeepLinkInArgv', () => {
  it('returns the last xdt-maker URL in argv', () => {
    expect(
      findDeepLinkInArgv(['electron.exe', '--flag', 'xdt-maker://session/a']),
    ).toBe('xdt-maker://session/a');
  });

  it('returns null when no xdt-maker URL present', () => {
    expect(findDeepLinkInArgv(['electron.exe', '--flag'])).toBeNull();
  });

  it('accepts both cindy and legacy xdt-maker schemes in argv', () => {
    expect(findDeepLinkInArgv(['electron.exe', 'cindy://session/a'])).toBe('cindy://session/a');
    expect(findDeepLinkInArgv(['electron.exe', 'xdt-maker://session/a'])).toBe(
      'xdt-maker://session/a',
    );
  });
});

describe('redactConsumedDeepLinkInArgv', () => {
  it('drops both schemes before restart without selecting or retaining an import', () => {
    const argv = ['electron', '--flag', 'cindy://session/keep', providerImportUrl('cindy'), providerImportUrl('xdt-maker')];
    redactConsumedDeepLinkInArgv(argv);
    expect(argv).toEqual(['electron', '--flag', 'cindy://session/keep', 'cindy://consumed', 'cindy://consumed']);
  });
  it('removes every import, including invalid and duplicate arguments, while retaining the selected URL for parsing', () => {
    const selected = providerImportUrl('xdt-maker');
    const argv = ['electron.exe', '--flag', 'cindy://session/keep', 'cindy://provider/import?invalid=FAKE', selected, selected];
    const url = findDeepLinkInArgv(argv)!;
    redactConsumedDeepLinkInArgv(argv, url);
    expect(argv).toEqual(['electron.exe', '--flag', 'cindy://session/keep', 'cindy://consumed', 'cindy://consumed', 'cindy://consumed']);
    expect(parseDeepLink(url)?.type).toBe('provider-import');
  });
  it('parses provider share links and never keeps their invitation in argv', () => {
    const link = `cindy://provider-share/join?invitation=${'a'.repeat(43)}&server=${encodeURIComponent('https://device-link.cindy.app')}`;
    expect(parseDeepLink(link)).toEqual({ type: 'provider-share-join', link });
    const argv = ['electron', link];
    redactConsumedDeepLinkInArgv(argv);
    expect(argv).toEqual(['electron', 'cindy://consumed']);
  });

  it('releases an overwritten cold-start draft before a renderer ever mounts', () => {
    setDeepLinkMainWindow(null);
    for (let i = 0; i < 130; i++) {
      const data = Buffer.from(JSON.stringify({
        kind: 'custom', name: `Draft ${i}`, auth: { method: 'apiKey', apiKey: 'FAKE-KEY' },
        endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1' }],
      })).toString('base64url');
      handleIncomingDeepLink(`cindy://provider/import?v=1&data=${data}`, 'cold-start-argv');
    }
    const draft = takePendingDeepLink();
    if (draft?.type !== 'provider-import') throw new Error('missing draft');
    expect(previewProviderImport(draft.importId, { dataOwnerId: null, generation: 0 }, []).name).toBe('Draft 129');
  });
  it('replaces a consumed URL without changing unrelated argv entries', () => {
    const argv = ['electron.exe', '--flag', 'cindy://provider/import?v=1&data=secret'];
    redactConsumedDeepLinkInArgv(argv, argv[2]!);
    expect(argv).toEqual(['electron.exe', '--flag', 'cindy://consumed']);
  });

  it('does nothing when the URL is no longer present', () => {
    const argv = ['electron.exe', 'cindy://other'];
    redactConsumedDeepLinkInArgv(argv, 'cindy://provider/import?v=1&data=secret');
    expect(argv).toEqual(['electron.exe', 'cindy://other']);
  });
});

describe('findOpenFolderInArgv', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  function withPlatform(platform: NodeJS.Platform, run: () => void): void {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }
  }

  it('parses --open-folder followed by a separate path arg', () => {
    expect(
      findOpenFolderInArgv([
        'electron.exe',
        OPEN_FOLDER_FLAG,
        'C:\\Users\\me\\projects\\foo',
      ]),
    ).toBe('C:\\Users\\me\\projects\\foo');
  });

  it('parses --open-folder=<path> compact form', () => {
    expect(
      findOpenFolderInArgv(['electron.exe', `${OPEN_FOLDER_FLAG}=C:\\Users\\me\\dir`]),
    ).toBe('C:\\Users\\me\\dir');
  });

  it('returns null when flag missing entirely', () => {
    expect(findOpenFolderInArgv(['electron.exe', '--other', 'value'])).toBeNull();
  });

  it('returns null when --open-folder is the very last arg (no value)', () => {
    expect(findOpenFolderInArgv(['electron.exe', OPEN_FOLDER_FLAG])).toBeNull();
  });

  it('returns null when --open-folder= has empty value', () => {
    expect(findOpenFolderInArgv(['electron.exe', `${OPEN_FOLDER_FLAG}=`])).toBeNull();
  });

  it('recovers when Electron second-instance argv interleaves Chromium flags before the folder path', () => {
    expect(
      findOpenFolderInArgv([
        'xdt-maker.exe',
        OPEN_FOLDER_FLAG,
        '--allow-file-access-from-files',
        '--enable-features=SharedArrayBuffer',
        'C:\\Users\\me\\Downloads\\temp',
      ]),
    ).toBe('C:\\Users\\me\\Downloads\\temp');
  });

  it('ignores Windows Chromium slash switches when recovering folder path', () => {
    expect(
      findOpenFolderInArgv([
        'xdt-maker.exe',
        OPEN_FOLDER_FLAG,
        '/prefetch:1',
        'C:\\Users\\me\\Downloads\\temp',
      ]),
    ).toBe('C:\\Users\\me\\Downloads\\temp');
  });

  it('returns null when only a Windows Chromium slash switch follows --open-folder', () => {
    expect(findOpenFolderInArgv(['xdt-maker.exe', OPEN_FOLDER_FLAG, '/prefetch:1'])).toBeNull();
  });

  it.runIf(process.platform !== 'win32')('keeps POSIX absolute paths while skipping slash switches', () => {
    expect(
      findOpenFolderInArgv([
        'xdt-maker',
        OPEN_FOLDER_FLAG,
        '/prefetch:1',
        '/tmp/xdt-maker-project',
      ]),
    ).toBe('/tmp/xdt-maker-project');
  });

  it('returns the first occurrence (deterministic when caller emits multiple)', () => {
    expect(
      findOpenFolderInArgv([
        OPEN_FOLDER_FLAG,
        'C:\\first\\path',
        OPEN_FOLDER_FLAG,
        'C:\\second\\path',
      ]),
    ).toBe('C:\\first\\path');
  });

  it('handles CJK / spaces in path verbatim (no URL decoding)', () => {
    const path = 'C:\\Users\\张三\\我的 项目';
    expect(findOpenFolderInArgv(['electron.exe', OPEN_FOLDER_FLAG, path])).toBe(
      path,
    );
  });

  it('restores the trailing backslash for a Windows drive root received with a trailing quote', () => {
    withPlatform('win32', () => {
      expect(findOpenFolderInArgv(['Cindy.exe', OPEN_FOLDER_FLAG, 'D:"'])).toBe('D:\\');
      expect(findOpenFolderInArgv(['Cindy.exe', `${OPEN_FOLDER_FLAG}=D:"`])).toBe('D:\\');
      expect(findOpenFolderInArgv(['Cindy.exe', OPEN_FOLDER_FLAG, 'D:\\temp"'])).toBe('D:\\temp\\');
    });
  });

  it('restores the trailing backslash for a Windows network share root received with a trailing quote', () => {
    withPlatform('win32', () => {
      expect(findOpenFolderInArgv(['Cindy.exe', OPEN_FOLDER_FLAG, '\\\\server\\share"'])).toBe('\\\\server\\share\\');
      expect(findOpenFolderInArgv(['Cindy.exe', `${OPEN_FOLDER_FLAG}=\\\\server\\share"`])).toBe('\\\\server\\share\\');
    });
  });

  it('leaves ordinary Windows folder paths unchanged', () => {
    withPlatform('win32', () => {
      for (const folder of [
        'C:\\Users\\me\\project',
        'C:\\Program Files\\My Project',
        '\\\\server\\share\\folder',
      ]) {
        expect(findOpenFolderInArgv(['Cindy.exe', OPEN_FOLDER_FLAG, folder])).toBe(folder);
        expect(findOpenFolderInArgv(['Cindy.exe', `${OPEN_FOLDER_FLAG}=${folder}`])).toBe(folder);
      }
    });
  });

  it('still rejects placeholders, empty values, relative paths and paths with quotes in the middle', () => {
    withPlatform('win32', () => {
      for (const value of [
        '%1',
        '%V',
        '',
        '.',
        '.\\folder',
        'folder',
        'D:""',
        'D:\\foo"bar',
        'D:\\foo"bar"',
        '/prefetch:1',
      ]) {
        expect(findOpenFolderInArgv(['Cindy.exe', OPEN_FOLDER_FLAG, value])).toBeNull();
        expect(findOpenFolderInArgv(['Cindy.exe', `${OPEN_FOLDER_FLAG}=${value}`])).toBeNull();
      }
    });
  });

  it.each(['darwin', 'linux'] as const)(
    'on %s, keeps the existing parsing without rewriting trailing quotes',
    (platform) => {
      withPlatform(platform, () => {
        expect(findOpenFolderInArgv(['electron', OPEN_FOLDER_FLAG, '/tmp/project'])).toBe('/tmp/project');
        expect(findOpenFolderInArgv(['electron', OPEN_FOLDER_FLAG, '/tmp/project with space'])).toBe('/tmp/project with space');
        expect(findOpenFolderInArgv(['electron', OPEN_FOLDER_FLAG, 'D:"'])).toBeNull();
        expect(findOpenFolderInArgv(['electron', OPEN_FOLDER_FLAG, '/tmp/project"'])).toBe('/tmp/project"');
      });
    },
  );
});

describe('findOpenShareFileInArgv', () => {
  it('parses --open-share-file followed by a .cshare path', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        OPEN_SHARE_FILE_FLAG,
        'C:\\Users\\me\\Downloads\\session.cshare',
      ]),
    ).toBe('C:\\Users\\me\\Downloads\\session.cshare');
  });

  it('parses --open-share-file=<path> compact form for legacy .xdtshare', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        `${OPEN_SHARE_FILE_FLAG}=D:\\shares\\old.xdtshare`,
      ]),
    ).toBe('D:\\shares\\old.xdtshare');
  });

  it('recovers when Electron second-instance argv interleaves Chromium flags before the share file path', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        OPEN_SHARE_FILE_FLAG,
        '--allow-file-access-from-files',
        'D:\\shares\\team.cshare',
      ]),
    ).toBe('D:\\shares\\team.cshare');
  });

  it('returns null when --open-share-file is the very last arg (no value)', () => {
    expect(findOpenShareFileInArgv(['xdt-maker.exe', OPEN_SHARE_FILE_FLAG])).toBeNull();
  });

  it('returns null when --open-share-file= has empty value', () => {
    expect(findOpenShareFileInArgv(['xdt-maker.exe', `${OPEN_SHARE_FILE_FLAG}=`])).toBeNull();
  });

  it('ignores Windows Chromium slash switches when recovering share file path', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker.exe',
        OPEN_SHARE_FILE_FLAG,
        '/prefetch:1',
        'D:\\shares\\team.cshare',
      ]),
    ).toBe('D:\\shares\\team.cshare');
  });

  it('returns null when only a Windows Chromium slash switch follows --open-share-file', () => {
    expect(findOpenShareFileInArgv(['xdt-maker.exe', OPEN_SHARE_FILE_FLAG, '/prefetch:1'])).toBeNull();
  });

  it.runIf(process.platform !== 'win32')('keeps POSIX share file paths while skipping slash switches', () => {
    expect(
      findOpenShareFileInArgv([
        'xdt-maker',
        OPEN_SHARE_FILE_FLAG,
        '/prefetch:1',
        '/tmp/team.cshare',
      ]),
    ).toBe('/tmp/team.cshare');
  });

  it.runIf(process.platform !== 'win32').each([
    {
      label: 'positional POSIX .cshare path',
      argv: ['cindy', '/tmp/session.cshare'],
      expected: '/tmp/session.cshare',
    },
    {
      label: 'positional legacy .xdtshare path after Chromium flag',
      argv: ['cindy', '--allow-file-access-from-files', '/tmp/Legacy.XDTSHARE'],
      expected: '/tmp/Legacy.XDTSHARE',
    },
    {
      label: 'local file:/// URI with percent-encoded spaces',
      argv: ['cindy', 'file:///home/user/my%20share.cshare'],
      expected: '/home/user/my share.cshare',
    },
    {
      label: 'file://localhost URI',
      argv: ['cindy', 'file://localhost/tmp/team.xdtshare'],
      expected: '/tmp/team.xdtshare',
    },
  ])('parses Linux file-association argv: $label', ({ argv, expected }) => {
    expect(findOpenShareFileInArgv(argv)).toBe(expected);
  });

  it.each([
    {
      label: 'remote host file:// URI is rejected',
      argv: ['cindy', 'file://evil.example/team.cshare'],
      expected: null,
    },
    {
      label: 'relative path is rejected',
      argv: ['cindy', 'relative/session.cshare'],
      expected: null,
    },
    {
      label: 'path belonging to --open-folder is ignored',
      argv: ['cindy', OPEN_FOLDER_FLAG, '/tmp/dir.cshare'],
      expected: null,
    },
  ])('rejects unusable file-association argv: $label', ({ argv, expected }) => {
    expect(findOpenShareFileInArgv(argv)).toBe(expected);
  });
});


describe('public plugin links are navigation only', () => {
  const id = 'c123456789012345678901234';
  it('opens exactly the referenced market resource', () => {
    expect(parseDeepLink(`cindy://plugin/${id}`)).toEqual({ type: 'plugin', pluginId: id });
  });
  it.each(['?install=1', '?url=https://example.test/package', '/releases/release', '#auto', '/../other'])('rejects extra behavior %s', suffix => {
    expect(parseDeepLink(`cindy://plugin/${id}${suffix}`)).toBeNull();
  });
  it('does not accept ghost names as server resource IDs', () => {
    expect(parseDeepLink('cindy://plugin/cindy-github')).toBeNull();
  });
});

describe('fixed local plugin share navigation', () => {
  const snapshotId = 'a'.repeat(32);
  it('keeps the exact snapshot through the loaded login page', () => {
    const window = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, show: vi.fn(), focus: vi.fn(),
      restore: vi.fn(), moveTop: vi.fn(), setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => false, send: vi.fn() } } as unknown as BrowserWindow;
    setDeepLinkMainWindow(window);
    handleIncomingDeepLink(`cindy://plugin-share/${snapshotId}`, 'open-url');
    expect(takePendingDeepLink()).toEqual({ type: 'local-plugin-share', snapshotId });
    expect(takePendingDeepLink()).toBeNull();
    setDeepLinkMainWindow(null);
  });
  it.each(['?install=1', '?url=https://example.test/file', '#auto', '/other', '/../other'])('rejects extra behavior %s', suffix => {
    expect(parseDeepLink(`cindy://plugin-share/${snapshotId}${suffix}`)).toBeNull();
  });
});

it('preserves settings device identity and refuses ambiguous settings links', () => {
  expect(parseDeepLink('cindy://settings-link/general?device=computer-a&query=font')).toEqual({
    type: 'settings-navigation', target: { tab: 'general', deviceId: 'computer-a', query: 'font' },
  });
  expect(parseDeepLink('cindy://settings-link/providers?device=a&device=b')).toBeNull();
  expect(parseDeepLink('cindy://settings-link/providers?device=a&command=run')).toBeNull();
});

describe('ask deep links', () => {
  it('parses plugin, optional namespace, and prompt across supported schemes', () => {
    expect(
      parseDeepLink('cindy://ask?plugin=workforce-ai-analysis&namespace=xd&prompt=%E6%9F%A5%E4%B8%80%E4%B8%8B%E6%9C%AC%E6%9C%88%E4%BA%BA%E6%95%B0'),
    ).toEqual({
      type: 'ask',
      plugin: 'workforce-ai-analysis',
      namespace: 'xd',
      prompt: '查一下本月人数',
    });
    expect(parseDeepLink('cindy://ask?plugin=cindy-github&namespace=_root')).toEqual({
      type: 'ask',
      plugin: 'cindy-github',
      namespace: null,
    });
    expect(parseDeepLink('cindy://ask/?plugin=cindy-github&namespace=local&prompt=line1%0D%0Aline2')).toEqual({
      type: 'ask',
      plugin: 'cindy-github',
      namespace: 'local',
      prompt: 'line1\nline2',
    });
    expect(parseDeepLink('xdt-maker://ask?prompt=hello+world')).toEqual({
      type: 'ask',
      prompt: 'hello world',
    });
  });

  it('builds round-trippable ask links and rejects invalid inputs', () => {
    const built = buildAskDeepLink({
      plugin: 'workforce-ai-analysis',
      namespace: 'xd',
      prompt: '  show headcount  ',
    });
    expect(parseDeepLink(built)).toEqual({
      type: 'ask',
      plugin: 'workforce-ai-analysis',
      namespace: 'xd',
      prompt: 'show headcount',
    });
    const rootBuilt = buildAskDeepLink({ plugin: 'cindy-github', namespace: null });
    expect(parseDeepLink(rootBuilt)).toEqual({
      type: 'ask',
      plugin: 'cindy-github',
      namespace: null,
    });
    expect(() => buildAskDeepLink({})).toThrow();
    expect(() => buildAskDeepLink({ namespace: 'xd', prompt: 'hi' })).toThrow();
    expect(() => buildAskDeepLink({ plugin: '../bad' })).toThrow();
  });

  it.each([
    'cindy://ask',
    'cindy://ask?',
    'cindy://ask?prompt=%20%20',
    'cindy://ask?plugin=../bad',
    'cindy://ask?plugin=BAD_ID',
    'cindy://ask?namespace=xd&prompt=hello',
    'cindy://ask?plugin=cindy-github&namespace=BAD_NS',
    'cindy://ask?plugin=cindy-github&prompt=bad%00char',
    `cindy://ask?prompt=${'a'.repeat(2001)}`,
  ])('rejects malformed ask link %s', (url) => {
    expect(parseDeepLink(url)).toBeNull();
  });

  it('buffers ask links through pending queue, redacts prompt in logs, and scrubs argv', () => {
    logs.info.mockClear();
    const secretPrompt = 'confidential-salary-query-2026';
    const url = buildAskDeepLink({ plugin: 'workforce-ai-analysis', namespace: 'xd', prompt: secretPrompt });
    const window = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      moveTop: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => false, send: vi.fn() },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(window);
    handleIncomingDeepLink(url, 'open-url');
    expect(JSON.stringify(logs.info.mock.calls)).not.toContain(secretPrompt);
    expect(takePendingDeepLink()).toEqual({
      type: 'ask',
      plugin: 'workforce-ai-analysis',
      namespace: 'xd',
      prompt: secretPrompt,
    });
    expect(takePendingDeepLink()).toBeNull();
    setDeepLinkMainWindow(null);

    const argv = ['cindy', url];
    redactConsumedDeepLinkInArgv(argv);
    expect(argv[1]).toBe('cindy://consumed');
  });
});

describe('topic reply links', () => {
  const [groupId, threadRootId, messageId] = [1, 2, 3].map(n => `12345678-1234-4234-8234-12345678900${n}`);
  const url = `cindy://group-thread/${groupId}/${threadRootId}/${messageId}`;
  it('dispatches the exact group reply from an authorized app and drops stale navigation', () => {
    const target = { type: 'chat-message', groupId, threadRootId, messageId };
    expect(parseDeepLink(url)).toEqual(target);
    const link = parseMcpAppCindyLink(url);
    expect(link).toEqual({ target, url });
    setDeepLinkMainWindow(null);
    openMcpAppCindyLink(link!);
    expect(takePendingDeepLink()).toEqual(target);
    openMcpAppCindyLink(link!);
    owner.generation++;
    expect(takePendingDeepLink()).toBeNull();
  });

  it('keeps an external topic reply link when the data owner changes before the renderer takes it', () => {
    const target = { type: 'chat-message', groupId, threadRootId, messageId };
    const generation = owner.generation;
    setDeepLinkMainWindow(null);
    try {
      handleIncomingDeepLink(url, 'open-url');
      owner.generation += 1;
      expect(takePendingDeepLink()).toEqual(target);
    } finally {
      takePendingDeepLink();
      owner.generation = generation;
    }
  });

  it.each([url + '?device=x', url + '#fragment', url + '/', url.replace(groupId!, 'bad'),
    url.replace(threadRootId!, 'bad'), url.replace(messageId!, threadRootId!), url.slice(0, -1)])('rejects %s', value => {
    expect(parseDeepLink(value)).toBeNull();
    expect(parseMcpAppCindyLink(value)).toBeNull();
  });

  it('preserves app session message and device', () => {
    const link = parseMcpAppCindyLink('cindy://session/topic?message=second&device=desk');
    setDeepLinkMainWindow(null);
    openMcpAppCindyLink(link!, 'other');
    expect(takePendingDeepLink()).toEqual({ type: 'session', id: 'topic', messageClientId: 'second', deviceId: 'desk' });
  });
});

describe('sendMainWindowMessage', () => {
  afterEach(() => {
    setDeepLinkMainWindow(null);
  });

  it('sends while only a subframe is loading and defers when the main frame is loading', () => {
    const send = vi.fn();
    let mainLoading = false;
    const win = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isLoading: () => true,
        isLoadingMainFrame: () => mainLoading,
        send,
      },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(win);

    expect(sendMainWindowMessage('region-screenshot:compose-wake', null)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith('region-screenshot:compose-wake', null);

    mainLoading = true;
    expect(sendMainWindowMessage('region-screenshot:compose-wake', null)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it('falls back to isLoading and rejects missing or destroyed main windows', () => {
    expect(sendMainWindowMessage('region-screenshot:compose-wake', null)).toBe(false);

    const send = vi.fn();
    let loading = false;
    let contentsDestroyed = false;
    const win = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => contentsDestroyed,
        isLoading: () => loading,
        send,
      },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(win);

    expect(sendMainWindowMessage('test:channel', { ok: true })).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith('test:channel', { ok: true });

    loading = true;
    expect(sendMainWindowMessage('test:channel', { ok: true })).toBe(false);

    loading = false;
    contentsDestroyed = true;
    expect(sendMainWindowMessage('test:channel', { ok: true })).toBe(false);
  });

  it.each(['wecom', 'dingtalk'] as const)('stamps %s settings-navigation with ownerStamp and drops stale-owner live dispatches', (provider) => {
    const send = vi.fn();
    const focus = vi.fn();
    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      show: vi.fn(),
      focus,
      restore: vi.fn(),
      moveTop: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      webContents: { isLoading: () => false, send },
    } as unknown as BrowserWindow;
    setDeepLinkMainWindow(win);
    const target = { deviceId: 'dev-1', tab: 'im-bot' as const, section: provider };
    try {
      owner.generation = 5;
      openMainWindowSettingsNavigation(
        target,
        { ownerScopeKey: '4', ownerStamp: { dataOwnerId: 'owner-old', ownerGeneration: 4 } },
        { orgImConnect: provider },
      );
      expect(send).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      expect(takePendingDeepLink()).toBeNull();

      const stamp = { dataOwnerId: 'owner-cur', ownerGeneration: 5 };
      openMainWindowSettingsNavigation(
        target,
        { ownerScopeKey: '5', ownerStamp: stamp },
        { orgImConnect: provider },
      );
      expect(send).toHaveBeenCalledWith('deep-link:navigate', {
        type: 'settings-navigation',
        target,
        orgImConnect: provider,
        ownerStamp: stamp,
      });

      setDeepLinkMainWindow(null);
      openMainWindowSettingsNavigation(
        target,
        { ownerScopeKey: '5', ownerStamp: stamp },
        { orgImConnect: provider },
      );
      expect(takePendingDeepLink()).toEqual({
        type: 'settings-navigation',
        target,
        orgImConnect: provider,
        ownerStamp: stamp,
      });
    } finally {
      setDeepLinkMainWindow(null);
      owner.generation = 1;
    }
  });
});
