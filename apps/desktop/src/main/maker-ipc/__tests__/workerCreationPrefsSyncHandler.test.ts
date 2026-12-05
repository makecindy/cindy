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
  // 回归：SYNC_WORKER_CREATION_PREFS 挂载于 ipcMain.on；非可信或销毁期调用必须静默拦截、
  // 不抛 uncaughtException，且不得修改进程级默认权限缓存。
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

// Unit: trusted IPC must mirror only the active owner's route, after sender admission.
// Previous tests covered permission only; stale owner stamps must not change model routing.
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
  // 快照里没带角色清单时第三个参数为 null。
  expect(setSelection).toHaveBeenLastCalledWith(route, owner, null);
  handler({}, { workerPermissionMode: null, ownerStamp: { ...owner, ownerGeneration: 1 }, selection: null });
  handler({}, { workerPermissionMode: null, ownerStamp: { ...owner, dataOwnerId: 'other' }, selection: null });
  trusted = false;
  expect(() => handler({}, { workerPermissionMode: 'auto', ownerStamp: owner, selection: null })).not.toThrow();
  expect(setSelection).toHaveBeenCalledTimes(1);
  expect(setWorkerPermissionMode.mock.calls).toEqual([['auto']]);
});

// 测试价值(unit)：协同角色清单以被控端为准(2026-11-10 用户裁决)，手机与远程控制的电脑经这两个
// 入口读写。生产入口 createWorkerCreationPrefsSyncHandler(镜像)与 createWorkerRolesHandlers(读写)。
// 此前没有这条路径。最小失败输入：别的账号的镜像、还没镜像到就读、不认识的操作、未登记的本机窗口。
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
    // 还没镜像到：明确报未就绪，控制端据此只显示内置角色。
    expect(() => handlers.get({})).toThrow('PRECONDITION_FAILED');
    mirror = roles;
    expect(handlers.get({})).toEqual(roles);

    expect(handlers.apply({}, { kind: 'forget', role: 'researcher', extra: 1 })).toEqual({ ok: true });
    expect(forwardMutation).toHaveBeenLastCalledWith({ kind: 'forget', role: 'researcher' }, owner);
    expect(() => handlers.apply({}, { kind: 'replace', roles: [] })).toThrow('INVALID_PARAMS');
    expect(forwardMutation).toHaveBeenCalledTimes(1);

    // 账号正在切换时不读不写；本机窗口的调用仍要过可信校验。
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


// The Desktop invoke implementation waits for its own live mirror. A stale
// caller must not receive the next owner's value while that read was waiting.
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

  // The registered remote invoke must identify a closed task-computer window.
  // The earlier unit used a false result stub and could not exercise this path.
  it('returns the window-unavailable reason after the mirrored main window closes', async () => {
    const app = mountWindow();
    ipc.mainWindow = null;
    await expect(app.reset()).rejects.toThrow('[PRECONDITION_FAILED] worker-prefs-window-unavailable');
    expect(app.frame.send).not.toHaveBeenCalled();
  });

  // A normal sync can confirm the cleared preference after the correlated
  // reply was lost. The same invoke succeeds without sending a second write.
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
