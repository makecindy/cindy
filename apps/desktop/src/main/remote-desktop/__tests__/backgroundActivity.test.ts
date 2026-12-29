import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
const bootstrap = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8');
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`Missing source boundary: ${start}`);
  return text.slice(from, to);
}
function compile(text: string, deps: Record<string, unknown>) {
  const js = transpileModule(text, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(deps), js)(...Object.values(deps));
}

describe('capture background activity is isolated from the chat window', () => {
  it('keeps capture unthrottled without changing the main-window workload policy', () => {
    const capture = readFileSync(new URL('../captureWindow.ts', import.meta.url), 'utf8');
    expect(capture).toContain('backgroundThrottling: false');
    expect(
      between(
        bootstrap,
        'function applyMainWindowBackgroundThrottling',
        'function focusMainWindow',
      ),
    ).not.toContain('isRemoteDesktopVideoActive');
  });
});

describe('remote desktop state polling', () => {
  it.each([false, true])(
    'excludes plugin screens from the desktop notice (controlling=%s)',
    (controlling) => {
      const active = { peer: 'other-computer', controlling };
      for (const liveSession of [null, {}]) {
        const update = vi.fn();
        const standbyPrivacyOwner = {};
        const setLocalPrivacyScreenActive = vi.fn();
        compile(
          between(source, 'function syncControlledOverlay', 'let displayAwake') +
            'syncControlledOverlay();',
          {
            remoteDesktop: { state: active, displayId: '1' },
            getActiveRemoteDaemonBridge: () => null,
            standbyPrivacyOwner,
            setLocalPrivacyScreenActive,
            x11LocalCapture: false,
            supportsNativePrivacyScreen: () => true,
            liveSession,
            privacyRequested: false,
            controllerDirectory: { name: () => 'Mac' },
            controlledOverlay: { update },
          },
        );
        expect(setLocalPrivacyScreenActive).toHaveBeenCalledExactlyOnceWith(standbyPrivacyOwner, false);
        expect(update).toHaveBeenCalledWith(
          liveSession ? null : { displayId: '1', ...active, name: 'Mac' },
        );
      }
    },
  );
  it('checks fresh Windows status only when explicitly requested for an enabled desktop', async () => {
    let enabled = true;
    const readWindowsDesktopSupport = vi.fn(async () => 'ready');
    const readWindowsDesktopRegistration = vi.fn(async () => 'ready');
    const assertTrustedAppRendererEvent = vi.fn();
    let handler: (event: unknown, check?: unknown) => Promise<Record<string, unknown>>;
    compile(between(source, '  ipcMain.handle(DESKTOP_LOCAL.STATE', '  let windowsSetupBusy'), {
      ipcMain: {
        handle: (_name: string, callback: typeof handler) => {
          handler = callback;
        },
      },
      DESKTOP_LOCAL: { STATE: 'state' },
      assertTrustedAppRendererEvent,
      readDeviceLinkSettings: () => ({ remoteDesktopEnabled: enabled }),
      getActiveRemoteDaemonBridge: () => null,
      remoteDesktop: { state: null },
      liveSession: null,
      controlledOverlay: { visible: false },
      permissions: { guideOpen: false },
      process: { platform: 'win32' },
      app: { isPackaged: true },
      readWindowsDesktopRegistration,
      readWindowsDesktopSupport,
      throwIpcError: (code: string) => {
        throw new Error(code);
      },
    });
    for (let poll = 0; poll < 60; poll++) {
      expect(await handler!({}, poll % 2 ? false : undefined)).not.toHaveProperty('windowsSupport');
    }
    expect(readWindowsDesktopRegistration).not.toHaveBeenCalled();
    enabled = false;
    const disabled = await handler!({}, true);
    expect(disabled).not.toHaveProperty('windowsSupport');
    expect(disabled).toHaveProperty('windowsRegistration', 'ready');
    expect(readWindowsDesktopRegistration).toHaveBeenCalledTimes(1);
    expect(readWindowsDesktopSupport).not.toHaveBeenCalled();
    enabled = true;
    expect(await handler!({}, true)).toHaveProperty('windowsSupport', 'ready');
    readWindowsDesktopSupport.mockResolvedValue('missing');
    expect(await handler!({}, true)).toHaveProperty('windowsSupport', 'missing');
    expect(readWindowsDesktopSupport).toHaveBeenCalledTimes(2);
    await expect(handler!({}, 'true')).rejects.toThrow('INVALID_PARAMS');
    expect(readWindowsDesktopSupport).toHaveBeenCalledTimes(2);
    expect(assertTrustedAppRendererEvent).toHaveBeenCalledTimes(64);
  });
});

describe('Windows lock screen approval', () => {
  it('allows local removal with remote desktop off and blocks unauthorized setup', async () => {
    const main = {};
    let enabled = false;
    const configureWindowsDesktopSupport = vi.fn(async () => {});
    const stop = vi.fn();
    let handler!: (event: { sender: object }, requested: boolean) => Promise<void>;
    compile(between(source, '  let windowsSetupBusy', '  ipcMain.handle(DESKTOP_LOCAL.ENABLE'), {
      ipcMain: {
        handle: (_name: string, callback: typeof handler) => {
          handler = callback;
        },
      },
      DESKTOP_LOCAL: { WINDOWS_SUPPORT: 'setup' },
      process: { platform: 'win32' },
      assertTrustedAppRendererEvent: vi.fn(),
      readDeviceLinkSettings: () => ({ remoteDesktopEnabled: enabled }),
      getDeepLinkMainWindow: () => ({ webContents: main }),
      remoteDesktop: { stop },
      configureWindowsDesktopSupport,
      windowsAvailable: false,
      throwIpcError: (code: string) => {
        throw new Error(code);
      },
    });
    await expect(handler({ sender: main }, true)).rejects.toThrow('PERMISSION_DENIED');
    await expect(handler({ sender: {} }, false)).rejects.toThrow('PERMISSION_DENIED');
    expect(stop).not.toHaveBeenCalled();
    expect(configureWindowsDesktopSupport).not.toHaveBeenCalled();
    await handler({ sender: main }, false);
    enabled = true;
    await expect(handler({ sender: {} }, true)).rejects.toThrow('PERMISSION_DENIED');
    await handler({ sender: main }, true);
    expect(configureWindowsDesktopSupport.mock.calls).toEqual([[false], [true]]);
    expect(stop).toHaveBeenCalledTimes(2);
  });
});
