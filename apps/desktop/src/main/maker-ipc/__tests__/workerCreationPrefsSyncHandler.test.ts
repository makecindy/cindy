import { afterEach, describe, expect, it, vi } from 'vitest';

import { ORCA_WORKER_PERMISSION_PREFERENCE } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { MAKER_SEND } from '../channels.js';
import { registerWorkerCreationPrefsIpc } from '../workerCreationPrefsIpc.js';
import { createWorkerCreationPrefsSyncHandler } from '../workerCreationPrefsSyncHandler.js';
import { createWorkerRolesHandlers } from '../workerRolesSync.js';
import { createDesktopWorkerPermissionPreferenceHandler } from '../workerPermissionPreference.js';
import type { OrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode.js';

const ipc = vi.hoisted(() => ({
  invoke: new Map<string, (event: Electron.IpcMainInvokeEvent, payload?: unknown) => unknown>(),
  send: new Map<string, (event: Electron.IpcMainEvent, payload: unknown) => void>(),
  owner: { dataOwnerId: 'ipc-owner', ownerGeneration: 1 },
  mainWindow: null as Electron.BrowserWindow | null,
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, callback: (event: Electron.IpcMainInvokeEvent, payload?: unknown) => unknown) => ipc.invoke.set(channel, callback),
    on: (channel: string, callback: (event: Electron.IpcMainEvent, payload: unknown) => void) => ipc.send.set(channel, callback),
  },
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ipc.owner,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../deepLink.js', () => ({ getDeepLinkMainWindow: () => ipc.mainWindow }));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => undefined,
  guardTrustedAppRendererIpcOnEvent: () => true,
  isTrustedAppRendererWindow: () => true,
}));


describe('worker creation prefs sync IPC boundary', () => {
  it('drops an untrusted sender without throwing before parsing or mutating the process-wide cache', () => {
    const isTrustedSender = vi.fn(() => false);
    const setWorkerPermissionMode = vi.fn();
    const handler = createWorkerCreationPrefsSyncHandler({
      isTrustedSender,
      setWorkerPermissionMode,
    });

    expect(() =>
      handler({ sender: 'webview' }, { workerPermissionMode: 'bypassPermissions' }),
    ).not.toThrow();
    expect(isTrustedSender).toHaveBeenCalledTimes(1);
    expect(setWorkerPermissionMode).not.toHaveBeenCalled();
  });

  it('accepts only supported permission modes from a trusted renderer', () => {
    const isTrustedSender = vi.fn(() => true);
    const setWorkerPermissionMode = vi.fn();
    const handler = createWorkerCreationPrefsSyncHandler({
      isTrustedSender,
      setWorkerPermissionMode,
    });

    handler({ sender: 'app' }, { workerPermissionMode: 'bypassPermissions' });
    handler({ sender: 'app' }, { workerPermissionMode: 'root' });
    handler({ sender: 'app' }, null);

    expect(isTrustedSender).toHaveBeenCalledTimes(3);
    expect(setWorkerPermissionMode).toHaveBeenCalledTimes(1);
    expect(setWorkerPermissionMode).toHaveBeenCalledWith('bypassPermissions');
  });
});

it('fences route and permission snapshots by sender and active owner generation', () => {
  const setSelection = vi.fn();
  const setWorkerPermissionMode = vi.fn();
  const owner = { dataOwnerId: 'owner', ownerGeneration: 2 };
  const route = { agent: 'pi', model: 'test-model', effort: 'high', fast: false, providerId: 'test', agentDeviceId: null };
  let trusted = true;
  const handler = createWorkerCreationPrefsSyncHandler({
    isTrustedSender: () => trusted,
    setWorkerPermissionMode, getActiveOwner: () => owner, setSelection,
  });
  handler({}, { workerPermissionMode: 'auto', ownerStamp: owner, selection: route });
  expect(setSelection).toHaveBeenLastCalledWith(route, owner, null);
  handler({}, { workerPermissionMode: null, ownerStamp: { ...owner, ownerGeneration: 1 }, selection: null });
  handler({}, { workerPermissionMode: null, ownerStamp: { ...owner, dataOwnerId: 'other' }, selection: null });
  trusted = false;
  expect(() => handler({}, { workerPermissionMode: 'auto', ownerStamp: owner, selection: null })).not.toThrow();
  expect(setSelection).toHaveBeenCalledTimes(1);
  expect(setWorkerPermissionMode.mock.calls).toEqual([['auto']]);
});

describe('worker roles remote read/write boundary', () => {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 2 };
  const roles = { roles: [{ role: 'reviewer', task: 'Check the diff' }, { role: 'researcher' }] };

  it('mirrors the role list only for the active owner and drops a list it cannot parse', () => {
    const setSelection = vi.fn();
    const handler = createWorkerCreationPrefsSyncHandler({
      isTrustedSender: vi.fn(() => true), setWorkerPermissionMode: vi.fn(), getActiveOwner: () => owner, setSelection,
    });
    handler({}, { workerPermissionMode: 'auto', ownerStamp: owner, roles });
    expect(setSelection).toHaveBeenLastCalledWith(null, owner, roles);
    handler({}, { workerPermissionMode: 'auto', ownerStamp: owner, roles: { roles: [{ role: '' }] } });
    expect(setSelection).toHaveBeenLastCalledWith(null, owner, null);
    handler({}, { workerPermissionMode: 'auto', ownerStamp: { ...owner, dataOwnerId: 'other' }, roles });
    expect(setSelection).toHaveBeenCalledTimes(2);
  });

  it('serves the mirror, refuses before it exists, and forwards only valid operations to the renderer', () => {
    let mirror: typeof roles | null = null;
    let remote = true;
    let pending = false;
    const forwardMutation = vi.fn(() => true);
    const assertTrustedSender = vi.fn(() => { throw new Error('untrusted'); });
    const handlers = createWorkerRolesHandlers({
      isDeviceLinkInvoke: () => remote,
      assertTrustedSender,
      getActiveOwner: () => owner,
      isBoundaryPending: () => pending,
      getRoles: () => mirror,
      forwardMutation,
    });
    expect(() => handlers.get({})).toThrow('PRECONDITION_FAILED');
    mirror = roles;
    expect(handlers.get({})).toEqual(roles);

    expect(handlers.apply({}, { kind: 'forget', role: 'researcher', extra: 1 })).toEqual({ ok: true });
    expect(forwardMutation).toHaveBeenLastCalledWith({ kind: 'forget', role: 'researcher' }, owner);
    expect(() => handlers.apply({}, { kind: 'replace', roles: [] })).toThrow('INVALID_PARAMS');
    expect(forwardMutation).toHaveBeenCalledTimes(1);

    pending = true;
    expect(() => handlers.get({})).toThrow('PRECONDITION_FAILED');
    expect(() => handlers.apply({}, { kind: 'forget', role: 'reviewer' })).toThrow('PRECONDITION_FAILED');
    pending = false;
    expect(assertTrustedSender).not.toHaveBeenCalled();
    remote = false;
    expect(() => handlers.get({})).toThrow('untrusted');
    expect(forwardMutation).toHaveBeenCalledTimes(1);
    remote = true;
    forwardMutation.mockReturnValueOnce(false);
    expect(() => handlers.apply({}, { kind: 'forget', role: 'reviewer' })).toThrow('PRECONDITION_FAILED');
  });
});


describe('worker permission preference invoke', () => {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  function setup() {
    let current = owner;
    let override: OrcaWorkerPermissionMode | null | undefined;
    const assertCaller = vi.fn();
    const resetOverride = vi.fn(async () => 'unconfirmed' as const);
    const handler = createDesktopWorkerPermissionPreferenceHandler({
      assertCaller,
      getActiveOwner: () => current,
      isBoundaryPending: () => false,
      readOverride: () => override,
      resetOverride,
    });
    return {
      handler, assertCaller, resetOverride,
      setOverride: (value: OrcaWorkerPermissionMode | null) => { override = value; },
      switchOwner: () => { current = { dataOwnerId: 'next', ownerGeneration: 2 }; },
    };
  }

  it('answers the original read when the mirror is ready and rejects a read across an owner change', async () => {
    const valid = setup();
    const read = valid.handler.handle({}, undefined);
    valid.setOverride('auto');
    valid.handler.mirrorUpdated();
    await expect(read).resolves.toMatchObject({ override: 'auto' });
    expect(valid.assertCaller).toHaveBeenCalledTimes(2);

    const moved = setup();
    const stale = moved.handler.handle({}, undefined);
    moved.switchOwner();
    moved.setOverride('bypassPermissions');
    moved.handler.mirrorUpdated();
    await expect(stale).rejects.toThrow('PRECONDITION_FAILED');
  });

  it('rejects a reset with no writable renderer and still reads the saved override', async () => {
    const app = setup();
    app.setOverride('bypassPermissions');
    await expect(app.handler.handle({}, { kind: 'reset', confirmedFullAccess: false }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(app.resetOverride).toHaveBeenCalledWith(owner, false);
    await expect(app.handler.handle({}, undefined)).resolves.toMatchObject({ override: 'bypassPermissions' });
  });

  it('requires confirmation and validates the role when clearing saved role permissions', async () => {
    const app = setup();
    app.setOverride(null);
    await expect(app.handler.handle({}, { kind: 'reset', confirmedFullAccess: false, role: 'reviewer' }))
      .rejects.toThrow('PERMISSION_DENIED');
    await expect(app.handler.handle({}, { kind: 'reset', confirmedFullAccess: true, role: '' }))
      .rejects.toThrow('INVALID_PARAMS');
    expect(app.resetOverride).not.toHaveBeenCalled();
    await expect(app.handler.handle({}, { kind: 'reset', confirmedFullAccess: true, role: 'reviewer' }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(app.resetOverride).toHaveBeenCalledWith(owner, true, 'reviewer');
  });
});


describe('registered Worker preferences IPC', () => {
  afterEach(() => {
    ipc.invoke.clear();
    ipc.send.clear();
    ipc.mainWindow = null;
    vi.useRealTimers();
  });

  function mountWindow() {
    const frame = { send: vi.fn() };
    const webContents = { mainFrame: frame, isCrashed: () => false, isLoadingMainFrame: () => false };
    ipc.mainWindow = { webContents } as unknown as Electron.BrowserWindow;
    registerWorkerCreationPrefsIpc();
    const mirror = (workerPermissionMode: OrcaWorkerPermissionMode | null) => {
      ipc.send.get(MAKER_SEND.SYNC_WORKER_CREATION_PREFS)!(
        { sender: webContents, senderFrame: frame } as unknown as Electron.IpcMainEvent,
        { workerPermissionMode, ownerStamp: ipc.owner },
      );
    };
    mirror('bypassPermissions');
    const reset = () => runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone',
      channel: ORCA_WORKER_PERMISSION_PREFERENCE,
      assertWorkerPreferenceAccess: () => undefined,
    }, () => Promise.resolve(ipc.invoke.get(ORCA_WORKER_PERMISSION_PREFERENCE)!(
      {} as Electron.IpcMainInvokeEvent, { kind: 'reset' },
    )));
    return { frame, mirror, reset };
  }

  it('returns the window-unavailable reason after the mirrored main window closes', async () => {
    const app = mountWindow();
    ipc.mainWindow = null;
    await expect(app.reset()).rejects.toThrow('[PRECONDITION_FAILED] worker-prefs-window-unavailable');
    expect(app.frame.send).not.toHaveBeenCalled();
  });

  it('returns the cleared mirror when the renderer acknowledgement times out', async () => {
    vi.useFakeTimers();
    const app = mountWindow();
    const result = app.reset().catch((error: unknown) => error);
    app.mirror(null);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toMatchObject({ override: null });
    expect(app.frame.send).toHaveBeenCalledTimes(1);
  });
});
