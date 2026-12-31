import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  options: vi.fn(),
  retentionV2Enabled: false,
  manage: vi.fn(),
  windowStateKeeper: vi.fn(),
  installWindowHiddenBroadcast: vi.fn(),
}));

vi.mock('electron', async () => {
  const stub = await import('../../../test/vitest/electron-stub');
  return { ...stub, BrowserWindow: class extends stub.BrowserWindow {
    constructor(options?: unknown) {
      super();
      if (options !== undefined) mocks.options(options);
    }
  } };
});
vi.mock('electron-window-state', () => ({ default: mocks.windowStateKeeper }));
vi.mock('../../clientEndpointsService.js', () => ({
  getBuildClientEndpoint: (key: string) => key === 'shareBaseUrl' ? 'https://share.example.test/site' : '',
}));
vi.mock('../../mcp-apps/retentionV2Flag.js', () => ({
  get mcpAppRetentionV2Enabled() { return mocks.retentionV2Enabled; },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../windowFocusClassifier.js', () => ({ markAppContentWindow: vi.fn() }));
vi.mock('../../window-behavior-settings-store.js', () => ({
  readWindowBehaviorSettings: () => ({ swallowActivationClick: true }),
}));
vi.mock('../../secondary-windows.js', () => ({ installExternalLinkGuards: vi.fn() }));
vi.mock('../../selection-context-menu.js', () => ({ installSelectionContextMenu: vi.fn() }));
vi.mock('../../appearance-settings-ipc.js', () => ({ applyAppearanceToWindow: vi.fn() }));
vi.mock('../registry.js', () => ({ markRsbWindowWebContentsId: vi.fn() }));
vi.mock('../../windowHiddenBroadcast.js', () => ({
  installWindowHiddenBroadcast: mocks.installWindowHiddenBroadcast,
}));

import { MCP_APP_RETENTION_V2_ARGUMENT } from '../../../shared/mcpAppRetentionFlag';
import { networkFileKeyArguments } from '../../networkFileKey';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../../shared/windowSlashCommands';
import {
  createVoiceGlobalShortcutSupportedArgument,
  supportsGlobalVoiceShortcut,
} from '../../../shared/voiceInputData';
import { setHostClientMode } from '../../host-client-mode';
import { createRightSidebarWindow } from '../window';
import { createSidebarTabWindow } from '../../sidebar-tab-window/window';

describe('createRightSidebarWindow window state', () => {
  beforeEach(() => {
    mocks.windowStateKeeper.mockReturnValue({
      x: 100,
      y: 120,
      width: 520,
      height: 860,
      manage: mocks.manage,
    });
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  });

  afterEach(() => {
    setHostClientMode(false);
    mocks.retentionV2Enabled = false;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([true, false])('passes the desktop mode to the sidebar preload (%s)', client => {
    setHostClientMode(client);
    createRightSidebarWindow();
    const voiceShortcut = createVoiceGlobalShortcutSupportedArgument(
      supportsGlobalVoiceShortcut(process.platform, process.env),
    );
    expect(mocks.options.mock.lastCall?.[0].webPreferences.additionalArguments).toEqual([
      voiceShortcut,
      '--cindy-share-base-url=https://share.example.test/site',
      ...(client ? [HOST_CLIENT_MODE_ARGUMENT] : []),
      ...networkFileKeyArguments(),
    ]);
  });

  it.each([false, true])('passes retention v2 to the sidebar and detached tab preloads (%s)', enabled => {
    mocks.retentionV2Enabled = enabled;
    createRightSidebarWindow();
    createSidebarTabWindow(1);
    expect(mocks.windowStateKeeper.mock.calls.map(([state]) => state.file))
      .toEqual(['right-sidebar-window-state.json', 'sidebar-tab-window-state.json']);
    expect(mocks.options).toHaveBeenCalledTimes(2);
    for (const [options] of mocks.options.mock.calls) {
      expect(options.webPreferences).toMatchObject({
        preload: expect.stringMatching(/(?:^|[/\\])sidebarWindowPreload\.js$/),
        additionalArguments: [
          createVoiceGlobalShortcutSupportedArgument(supportsGlobalVoiceShortcut(process.platform, process.env)),
          '--cindy-share-base-url=https://share.example.test/site',
          ...(enabled ? [MCP_APP_RETENTION_V2_ARGUMENT] : []),
          ...networkFileKeyArguments(),
        ],
      });
    }
  });

  it('restores geometry without restoring modes that can reveal the hidden prewarm window', () => {
    const win = createRightSidebarWindow();

    expect(mocks.windowStateKeeper).toHaveBeenCalledWith({
      defaultWidth: 520,
      defaultHeight: 860,
      file: 'right-sidebar-window-state.json',
      maximize: false,
      fullScreen: false,
    });
    expect(mocks.manage).toHaveBeenCalledWith(win);
    expect(mocks.installWindowHiddenBroadcast).toHaveBeenCalledWith(win);
  });
});
