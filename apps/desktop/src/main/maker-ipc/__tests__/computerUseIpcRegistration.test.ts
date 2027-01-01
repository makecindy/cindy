import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { MAKER_INVOKE, MAKER_PUSH, MAKER_SEND } from '../channels.js';
import { getComputerPermissionGuideMode } from '../computerPermissionGuideEligibility.js';
import { MAC_ACCESSIBILITY_SETTINGS_URL, MAC_SCREEN_RECORDING_SETTINGS_URL, parseComputerPermissionGrantRequest } from '../../computer-permission-guide/request.js';
import {
  beginComputerDriverMaintenance,
  hasActiveComputerDriverMaintenance,
  isComputerDriverMaintenancePaused,
  pauseComputerDriverMaintenanceForClientUpgrade,
  resetComputerDriverMaintenanceLeaseForTests,
} from '../../host-platform/computer-maintenance-lease.js';

const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const bootstrapSource = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function slice(source: string, from: string, through: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(through, start);
  if (start < 0 || end < 0) throw new Error(`slice anchor missing: ${start < 0 ? from : through}`);
  return source.slice(start, end + through.length);
}

function compile<T>(code: string, bindings: Record<string, unknown>): T {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings)) as T;
}

function createFakeIpcMain(order: string[]) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const listeners = new Map<string, (...args: unknown[]) => unknown>();
  return {
    handlers,
    listeners,
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      order.push(`handle ${channel}`);
      handlers.set(channel, fn);
    }),
    on: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      order.push(`on ${channel}`);
      listeners.set(channel, fn);
    }),
  };
}

const COMPUTER_USE_REGISTRATIONS = [
  'handle maker:computer:status',
  'handle maker:computer:install-driver',
  'handle maker:computer:grant-permissions',
  'handle maker:computer:driver-icon',
  'handle maker:computer:permission-guide-status',
  'on maker:computer:permission-app-drag-start',
  'handle maker:computer:permission-app-drag-end',
  'handle maker:computer:cancel-permission-grant',
  'handle maker:computer:check-update',
  'handle maker:computer:update-driver',
];

function loadRegisterComputerUseIpc(ipcMain: ReturnType<typeof createFakeIpcMain>, deps: Record<string, unknown> = {}) {
  const fnSource = slice(registerSource, 'export function registerComputerUseIpc(): void {', '\n}\n')
    .replace(/^export /, '');
  const stub = () => vi.fn();
  return compile<() => void>(`${fnSource}\nreturn registerComputerUseIpc;`, {
    ipcMain,
    MAKER_INVOKE,
    MAKER_SEND,
    MAKER_PUSH,
    BrowserWindow: { fromWebContents: stub(), getAllWindows: () => [] },
    throwIpcError: (code: string, message: string) => { throw new Error(`[${code}] ${message}`); },
    assertTrustedAppRendererEvent: stub(),
    readComputerStatusForSettings: stub(),
    getComputerDriverStatus: stub(),
    refreshComputerPermissionGuideWindow: stub(),
    installComputerDriver: stub(),
    parseComputerPermissionGrantRequest: stub(),
    getComputerPermissionGuideMode,
    MAC_ACCESSIBILITY_SETTINGS_URL,
    getComputerPermissionPaneUrl: stub(),
    getComputerDriverAppBundlePath: stub(),
    seedOpenedPermissionPane: stub(),
    openComputerPermissionPaneForStatus: stub(),
    pauseComputerDriverPermissionProbe: stub(),
    showComputerPermissionGuideWindow: stub(),
    grantComputerDriverPermissions: stub(),
    closeComputerPermissionGuideWindow: stub(),
    getComputerDriverAppIcon: stub(),
    getComputerPermissionGuideStatus: stub(),
    startComputerPermissionAppDrag: stub(),
    finishComputerPermissionAppDrag: stub(),
    isComputerPermissionGuideWebContents: stub(),
    cancelComputerDriverPermissionGrant: stub(),
    checkComputerDriverUpdate: stub(),
    updateComputerDriver: stub(),
    beginComputerDriverMaintenance: () => () => {},
    isComputerDriverMaintenancePaused: () => false,
    isComputerDriverBackgroundUpdateInstalling: () => false,
    ...deps,
  });
}

describe('computer-use IPC registration', () => {
  it('rejects permission requests before probing or opening the guide during a background install', async () => {
    const ipcMain = createFakeIpcMain([]);
    const getComputerDriverStatus = vi.fn();
    const openComputerPermissionPaneForStatus = vi.fn();
    const grantComputerDriverPermissions = vi.fn();
    loadRegisterComputerUseIpc(ipcMain, {
      isComputerDriverBackgroundUpdateInstalling: () => true,
      parseComputerPermissionGrantRequest,
      getComputerPermissionGuideMode: () => 'drag',
      getComputerDriverStatus,
      openComputerPermissionPaneForStatus,
      grantComputerDriverPermissions,
    })();
    await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS)?.({}, { showGuide: true }))
      .rejects.toThrow('[PRECONDITION_FAILED]');
    expect(getComputerDriverStatus).not.toHaveBeenCalled();
    expect(openComputerPermissionPaneForStatus).not.toHaveBeenCalled();
    expect(grantComputerDriverPermissions).not.toHaveBeenCalled();
  });

  it('does not open the picker or start the driver if Settings closes during preflight', async () => {
    const ipcMain = createFakeIpcMain([]);
    const status = { permissionState: { accessibility: 'missing', screenRecording: 'missing' } };
    let finish!: (value: typeof status) => void;
    const preflight = new Promise<typeof status>((resolve) => { finish = resolve; });
    const openExternal = vi.fn();
    const grantComputerDriverPermissions = vi.fn();
    loadRegisterComputerUseIpc(ipcMain, {
      getComputerPermissionGuideMode: () => 'settings',
      parseComputerPermissionGrantRequest,
      shell: { openExternal },
      getComputerDriverStatus: () => preflight,
      getComputerPermissionPaneUrl: () => MAC_ACCESSIBILITY_SETTINGS_URL,
      grantComputerDriverPermissions,
    })();
    const start = ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS)?.({}, { showGuide: true });
    await ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_CANCEL_PERMISSION_GRANT)?.({});
    finish(status);
    await expect(start).resolves.toMatchObject({ ok: false });
    expect(openExternal).not.toHaveBeenCalled();
    expect(grantComputerDriverPermissions).not.toHaveBeenCalled();
  });

  it('opens the existing drag guide for a bundled driver on macOS Monterey', async () => {
    const ipcMain = createFakeIpcMain([]);
    const status = { permissionState: { accessibility: 'missing', screenRecording: 'missing' } };
    const result = { ok: false, status };
    const showGuide = vi.fn();
    const openPane = vi.fn();
    const grant = vi.fn(async () => result);
    const owner = {};
    loadRegisterComputerUseIpc(ipcMain, {
      process: { platform: 'darwin', getSystemVersion: () => '12.7.6' },
      BrowserWindow: { fromWebContents: () => owner },
      parseComputerPermissionGrantRequest,
      getComputerDriverAppBundlePath: () => '/Applications/CuaDriver.app',
      getComputerDriverStatus: async () => status,
      openComputerPermissionPaneForStatus: openPane,
      showComputerPermissionGuideWindow: showGuide,
      grantComputerDriverPermissions: grant,
    })();
    await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS)?.({}, { showGuide: true }))
      .resolves.toEqual(result);
    expect(openPane).toHaveBeenCalledExactlyOnceWith(status);
    expect(showGuide).toHaveBeenCalledExactlyOnceWith(owner, status);
    expect(grant).toHaveBeenCalledExactlyOnceWith(status);
  });

  it.each([false, true])('starts the real driver grant without waiting for a drag on 27.3 (badge=%s)', async (badge) => {
    const ipcMain = createFakeIpcMain([]);
    const status = { permissionState: { accessibility: 'missing', screenRecording: 'missing' } };
    const grantComputerDriverPermissions = vi.fn(async () => ({ ok: false, status }));
    const openExternal = vi.fn(async () => {});
    const pauseComputerDriverPermissionProbe = vi.fn();
    loadRegisterComputerUseIpc(ipcMain, {
      process: { platform: 'darwin', getSystemVersion: () => '27.3' },
      shell: { openExternal },
      parseComputerPermissionGrantRequest,
      getComputerDriverAppBundlePath: () => '/Applications/CuaDriver.app',
      getComputerDriverStatus: async () => status,
      getComputerPermissionPaneUrl: () => MAC_ACCESSIBILITY_SETTINGS_URL,
      grantComputerDriverPermissions,
      pauseComputerDriverPermissionProbe,
    })();
    const result = await ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS)?.({}, {
      showGuide: true,
      ...(badge ? { openedPaneUrl: MAC_SCREEN_RECORDING_SETTINGS_URL } : {}),
    });
    expect(openExternal.mock.calls).toEqual(badge ? [] : [[MAC_ACCESSIBILITY_SETTINGS_URL]]);
    expect(result).toEqual({ ok: false, status, ...(badge ? {} : { continueToScreenRecording: true }) });
    expect(pauseComputerDriverPermissionProbe).not.toHaveBeenCalled();
    expect(grantComputerDriverPermissions).toHaveBeenCalledExactlyOnceWith(status);
  });

  it('registers exactly the ten Computer Use channels, in their original order, with the same handlers', async () => {
    const order: string[] = [];
    const ipcMain = createFakeIpcMain(order);
    const readComputerStatusForSettings = vi.fn(async () => ({ installed: true }));
    const getComputerDriverStatus = vi.fn();
    const refreshComputerPermissionGuideWindow = vi.fn();
    loadRegisterComputerUseIpc(ipcMain, {
      readComputerStatusForSettings,
      getComputerDriverStatus,
      refreshComputerPermissionGuideWindow,
    })();

    expect(order).toEqual(COMPUTER_USE_REGISTRATIONS);
    await expect(ipcMain.handlers.get('maker:computer:status')?.({}, { force: true })).resolves.toEqual({ installed: true });
    expect(readComputerStatusForSettings).toHaveBeenCalledWith({ force: true }, {
      getStatus: getComputerDriverStatus,
      refreshPermissionGuide: refreshComputerPermissionGuideWindow,
    });
  });

  it('embedded Maker registers the shared chat display cache handler once', () => {
    const registration = slice(registerSource, '  ipcMain.handle(MAKER_INVOKE.BOT_GROUP_DELETE,',
      '  const botWindowAccess = createBotWindowAccess(');
    const registerChatDisplayCacheIpc = vi.fn();
    compile<() => void>(`return () => {
${registration}{});
};`, {
      ipcMain: createFakeIpcMain([]), MAKER_INVOKE, registerChatDisplayCacheIpc, createBotWindowAccess: vi.fn(),
    })();
    expect(registerChatDisplayCacheIpc).toHaveBeenCalledTimes(1);
  });

  it('embedded mode keeps the tail of registerMakerIpc in the same order', () => {
    const order: string[] = [];
    const ipcMain = createFakeIpcMain(order);
    const registerComputerUseIpc = loadRegisterComputerUseIpc(ipcMain);
    const tail = slice(
      registerSource,
      '  registerAndroidAutomationHandlers(createElectronIpcHandlerRegistry());',
      "  log.info('maker:* IPC handlers registered');",
    );
    compile<() => void>(`return () => {\n${tail}\n};`, {
      ipcMain,
      MAKER_INVOKE,
      registerComputerUseIpc,
      registerAndroidAutomationHandlers: () => order.push('android automation handlers'),
      createElectronIpcHandlerRegistry: () => ({}),
      getBrowserAvailability: vi.fn(),
      openBrowserForLogin: vi.fn(),
      isBrowserOpenForLoginError: vi.fn(),
      throwIpcError: vi.fn(),
      log: { info: (message: string) => order.push(`log ${message}`), warn: vi.fn() },
    })();

    expect(order).toEqual([
      'android automation handlers',
      'handle maker:browser:status',
      'handle maker:browser:open-for-login',
      ...COMPUTER_USE_REGISTRATIONS,
      'log maker:* IPC handlers registered',
    ]);
  });

  it('client mode registers window commands and Computer Use after splash without assembling Maker', () => {
    const branch = slice(
      bootstrapSource,
      '    if (hostClientMode) {\n      makerIpcsRegistered = true;',
      '      return;\n    }\n',
    );
    const registerAtContextListIpc = vi.fn((readOwner: () => unknown) => readOwner());
    const registerClientDesktopCommands = vi.fn();
    const registerChatDisplayCacheIpc = vi.fn();
    const registerFileBrowserTreeIpc = vi.fn();
    const registerRemoteSshInstallCommandIpc = vi.fn();
    const projectWindowOwnerStamp = vi.fn(() => ({ dataOwnerId: 'owner', ownerGeneration: 7 }));
    const run = (registerComputerUseIpc: () => void, consoleError = vi.fn()) =>
      compile<() => { runtimeAssembled: boolean; registered: boolean }>(
        `return () => {\n  let makerIpcsRegistered = false;\n  const runtimeAssembled = (() => {\n${branch}\n    return true;\n  })() === true;\n  return { runtimeAssembled, registered: makerIpcsRegistered };\n};`,
        {
          hostClientMode: true, registerComputerUseIpc, registerClientDesktopCommands, registerFileBrowserTreeIpc, registerChatDisplayCacheIpc,
          registerRemoteSshInstallCommandIpc,
          registerAtContextListIpc, isAppSessionBoundaryPending: () => false,
          ipcMain: {}, console: { error: consoleError }, projectWindowOwnerStamp,
        },
      )();

    const register = vi.fn();
    expect(run(register)).toEqual({ runtimeAssembled: false, registered: true });
    expect(register).toHaveBeenCalledTimes(1);
    expect(registerAtContextListIpc).toHaveReturnedWith({ dataOwnerId: 'owner', ownerGeneration: 7 });
    expect(registerClientDesktopCommands).toHaveBeenCalledTimes(1);
    expect(registerChatDisplayCacheIpc).toHaveBeenCalledTimes(1);
    expect(registerChatDisplayCacheIpc).toHaveBeenCalledWith(projectWindowOwnerStamp);
    expect(registerRemoteSshInstallCommandIpc).toHaveBeenCalledTimes(1);

    const consoleError = vi.fn();
    const failing = vi.fn(() => { throw new Error('Attempted to register a second handler'); });
    expect(run(failing, consoleError)).toEqual({ runtimeAssembled: false, registered: true });
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  it('rejects new driver install/update/grant admissions while client upgrade freeze is active and allows joinOnly', async () => {
    resetComputerDriverMaintenanceLeaseForTests();
    const ipcMain = createFakeIpcMain([]);
    const installDriver = vi.fn(async () => ({ ok: true }));
    const updateDriver = vi.fn(async () => ({ ok: true }));
    const grantPermissions = vi.fn(async () => ({ ok: true }));
    const getStatus = vi.fn(async () => ({ installed: true }));
    const startDrag = vi.fn();
    loadRegisterComputerUseIpc(ipcMain, {
      beginComputerDriverMaintenance,
      isComputerDriverMaintenancePaused,
      installComputerDriver: installDriver,
      updateComputerDriver: updateDriver,
      grantComputerDriverPermissions: grantPermissions,
      getComputerDriverStatus: getStatus,
      startComputerPermissionAppDrag: startDrag,
      parseComputerPermissionGrantRequest,
    })();

    const lease = pauseComputerDriverMaintenanceForClientUpgrade();
    expect(lease).not.toBeNull();
    try {
      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_INSTALL_DRIVER)?.({}))
        .rejects.toThrow(/\[PRECONDITION_FAILED\]/);
      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_UPDATE_DRIVER)?.({}, {}))
        .rejects.toThrow(/\[PRECONDITION_FAILED\]/);
      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS)?.({}, { showGuide: false }))
        .rejects.toThrow(/\[PRECONDITION_FAILED\]/);
      ipcMain.listeners.get(MAKER_SEND.COMPUTER_PERMISSION_APP_DRAG_START)?.({ sender: {} });
      expect(installDriver).not.toHaveBeenCalled();
      expect(grantPermissions).not.toHaveBeenCalled();
      expect(getStatus).not.toHaveBeenCalled();
      expect(startDrag).not.toHaveBeenCalled();

      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_UPDATE_DRIVER)?.({}, { joinOnly: true }))
        .resolves.toEqual({ ok: true });
      expect(updateDriver).toHaveBeenCalledTimes(1);
    } finally {
      lease?.release();
      resetComputerDriverMaintenanceLeaseForTests();
    }
  });

  it('releases the maintenance lease when install, update, or grant setup throws synchronously or asynchronously', async () => {
    resetComputerDriverMaintenanceLeaseForTests();
    const ipcMain = createFakeIpcMain([]);
    loadRegisterComputerUseIpc(ipcMain, {
      beginComputerDriverMaintenance,
      isComputerDriverMaintenancePaused,
      installComputerDriver: vi.fn(async () => { throw new Error('install-failed'); }),
      updateComputerDriver: vi.fn(async () => { throw new Error('update-failed'); }),
      getComputerDriverAppBundlePath: () => { throw new Error('sync-bundle-path-failed'); },
      parseComputerPermissionGrantRequest,
    })();
    try {
      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_INSTALL_DRIVER)?.({}))
        .rejects.toThrow(/\[INTERNAL\] install-failed/);
      expect(hasActiveComputerDriverMaintenance()).toBe(false);

      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_UPDATE_DRIVER)?.({}, {}))
        .rejects.toThrow(/\[INTERNAL\] update-failed/);
      expect(hasActiveComputerDriverMaintenance()).toBe(false);

      await expect(ipcMain.handlers.get(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS)?.({}, { showGuide: true }))
        .rejects.toThrow(/\[INTERNAL\] sync-bundle-path-failed/);
      expect(hasActiveComputerDriverMaintenance()).toBe(false);
    } finally {
      resetComputerDriverMaintenanceLeaseForTests();
    }
  });
});

describe('composer draft and remote outbox boot-eager IPC registration', () => {
  it('registers composer draft sync in embedded mode and skips it in hostClientMode during pre-window boot', () => {
    const registrationBlock = slice(
      bootstrapSource,
      '  registerModelVisibilityOwnerClaimIpc();',
      '  registerRemotePrecreatedWorktreeLedgerIpc();',
    );
    const run = (hostClientMode: boolean) => {
      const order: string[] = [];
      compile<() => void>(`return () => {\n${registrationBlock}\n};`, {
        hostClientMode,
        registerModelVisibilityOwnerClaimIpc: () => order.push('model-visibility-owner-claim'),
        registerModelVisibilitySyncIpc: () => order.push('model-visibility-sync'),
        registerComposerDraftSyncIpc: () => order.push('composer-draft-sync'),
        registerSidebarSettingsIpc: () => order.push('sidebar-settings'),
        registerTaskManagementIpc: () => order.push('task-management'),
        registerAgentPowerNotice: () => order.push('agent-power-notice'),
        onQuit: () => {},
        registerProjectOrderIpc: () => order.push('project-order'),
        registerSettingsRecoveryRefresh: () => order.push('settings-recovery'),
        registerRemotePrecreatedWorktreeLedgerIpc: () => order.push('remote-precreated-worktree-ledger'),
      })();
      return order;
    };

    expect(run(false)).toContain('composer-draft-sync');
    expect(run(true)).not.toContain('composer-draft-sync');
  });

  it('registerComposerDraftSyncIpc forwards broadcastToAllWindows and registerMakerIpc does not re-register composer draft IPC', () => {
    const helperSource = slice(
      registerSource,
      'export function registerComposerDraftSyncIpc(): void {',
      '\n}\n',
    ).replace(/^export /, '');
    const registerComposerDraftIpc = vi.fn();
    const broadcastToAllWindows = vi.fn();
    compile<() => void>(`${helperSource}\nreturn registerComposerDraftSyncIpc;`, {
      registerComposerDraftIpc,
      broadcastToAllWindows,
    })();
    expect(registerComposerDraftIpc).toHaveBeenCalledExactlyOnceWith({ broadcastToAllWindows });

    registerComposerDraftIpc.mockClear();
    const makerDraftSection = slice(
      registerSource,
      '  ipcMain.handle(MAKER_INVOKE.GET_NEW_MAKER_DEFAULTS,',
      '  ipcMain.handle(MAKER_INVOKE.APPLY_NEW_MAKER_DRAFT_PREF,',
    );
    const order: string[] = [];
    compile<() => void>(`return () => {\n${makerDraftSection} () => {});\n};`, {
      ipcMain: createFakeIpcMain(order),
      MAKER_INVOKE,
      getRemoteNewMakerDefaults: vi.fn(),
      requireAgentKind: vi.fn(),
      registerComposerDraftIpc,
      broadcastToAllWindows,
    })();
    expect(registerComposerDraftIpc).not.toHaveBeenCalled();
    expect(order).toEqual([
      `handle ${MAKER_INVOKE.GET_NEW_MAKER_DEFAULTS}`,
      `handle ${MAKER_INVOKE.APPLY_NEW_MAKER_DRAFT_PREF}`,
    ]);
  });
});
