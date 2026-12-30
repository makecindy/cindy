import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { extractIpcError } from '../../renderer/utils/ipcError';

const showItemInFolderMock = vi.fn();
const suggestNameMock = vi.fn();
const detectCwdMock = vi.fn();
const listBranchesMock = vi.fn();
const readOriginDefaultBranchMock = vi.fn();
vi.mock('../worktree/branchSync', () => ({
  readOriginDefaultBranch: (...args: unknown[]) => readOriginDefaultBranchMock(...args),
  readBranchSyncStatus: vi.fn(),
  syncBranch: vi.fn(),
}));
type Handler = (event: unknown, req: unknown) => unknown | Promise<unknown>;
const handlers = new Map<string, Handler>();
const ipcMainMock = {
  handle: (channel: string, handler: Handler) => {
    handlers.set(channel, handler);
  },
  removeHandler: (channel: string) => { handlers.delete(channel); },
};

vi.mock('electron', () => ({
  ipcMain: ipcMainMock,
  shell: { showItemInFolder: (p: string) => showItemInFolderMock(p) },
}));

const restoreWorktreeForSessionMock = vi.fn();
vi.mock('../worktree/restore', () => ({
  getWorktreeRestoreStatus: vi.fn(),
  restoreWorktreeForSession: (sessionId: string) => restoreWorktreeForSessionMock(sessionId),
}));

const getAllPathsMock = vi.fn(() => [] as string[]);
vi.mock('../worktree/worktreeStore', () => ({
  getAllPaths: () => getAllPathsMock(),
  getAll: () => [],
  get: () => null,
  set: vi.fn(),
  del: vi.fn(),
  _setStoreForTests: vi.fn(),
}));

vi.mock('../worktree/WorktreeManagerPorts.desktop', () => ({}));
vi.mock('../worktree/WorktreeManager', () => ({
  createWorktree: vi.fn(),
  detectCwd: (...args: unknown[]) => detectCwdMock(...args),
  getForSession: vi.fn(),
  listAll: vi.fn(),
  suggestName: (...args: unknown[]) => suggestNameMock(...args),
  listBranches: (...args: unknown[]) => listBranchesMock(...args),
}));

let registerWorktreeIpc: typeof import('../worktree/index').registerWorktreeIpc;

beforeEach(async () => {
  showItemInFolderMock.mockReset();
  suggestNameMock.mockReset();
  detectCwdMock.mockReset();
  listBranchesMock.mockReset();
  readOriginDefaultBranchMock.mockReset();
  getAllPathsMock.mockReset();
  handlers.clear();
  if (!registerWorktreeIpc) {
    ({ registerWorktreeIpc } = await import('../worktree/index'));
  }
  registerWorktreeIpc(ipcMainMock as unknown as Electron.IpcMain);
});

describe('worktree restore IPC routing', () => {
  it.each([false, true])('keeps Device Link on the legacy handler (Host client: %s)', async (hostClient) => {
    const { findHostIpcEntry } = await import('@cindy/maker-shared/host-ipc-registry');
    const { setHostClientMode } = await import('../host-client-mode');
    const { claimProxiedChannels } = await import('../host-delegation');
    const { registerHostIpcProxies } = await import('../host-ipc-proxy');
    const { installInvokeCapture, dispatchLocalInvoke, __testing } = await import('../device-link/invoke-registry');
    const channel = 'worktree:restore-for-session';
    const original = { ...ipcMainMock };
    const trusted = { sender: new EventEmitter() };
    const hostResult = { ok: true, snapshotApplied: true };
    const legacyResult = { ok: false, reason: 'gone' };
    const invokeHost = vi.fn(async () => hostResult);
    const assertTrusted = (event: unknown) => {
      if (event !== trusted) throw new Error('PERMISSION_DENIED');
    };
    restoreWorktreeForSessionMock.mockReset().mockResolvedValue(legacyResult);
    try {
      installInvokeCapture();
      setHostClientMode(hostClient);
      if (hostClient) {
        const routes = registerHostIpcProxies({
          ipcMain: ipcMainMock as unknown as Electron.IpcMain,
          entries: [findHostIpcEntry(channel)!],
          proxy: { invoke: invokeHost, captureEvent: () => async () => {}, invalidate: () => {} },
          admit: { 'trusted-app-renderer': assertTrusted, 'trusted-main-shell-renderer': assertTrusted, 'trusted-main-window-main-frame': assertTrusted },
        });
        claimProxiedChannels(ipcMainMock, () => {}, routes);
      }
      registerWorktreeIpc(ipcMainMock as unknown as Electron.IpcMain);
      if (hostClient) {
        await expect(handlers.get(channel)!({}, 'local')).rejects.toThrow('PERMISSION_DENIED');
        expect(invokeHost).not.toHaveBeenCalled();
        await expect(handlers.get(channel)!(trusted, 'local')).resolves.toEqual(hostResult);
        expect(invokeHost).toHaveBeenCalledOnce();
        expect(invokeHost.mock.calls).toEqual([[findHostIpcEntry(channel), ['local'], expect.objectContaining({ signal: expect.any(AbortSignal) })]]);
        expect(restoreWorktreeForSessionMock).not.toHaveBeenCalled();
      } else {
        await expect(handlers.get(channel)!(trusted, 'local')).resolves.toEqual(legacyResult);
        expect(restoreWorktreeForSessionMock).toHaveBeenCalledExactlyOnceWith('local');
      }
      restoreWorktreeForSessionMock.mockClear();
      await expect(dispatchLocalInvoke(channel, ['remote'])).resolves.toEqual(legacyResult);
      expect(restoreWorktreeForSessionMock).toHaveBeenCalledExactlyOnceWith('remote');
      expect(invokeHost).toHaveBeenCalledTimes(Number(hostClient));
    } finally {
      setHostClientMode(false);
      __testing.reset();
      Object.assign(ipcMainMock, original);
      Reflect.deleteProperty(ipcMainMock, '__originalHandle');
    }
  });
});

function callReveal(req: unknown): Promise<unknown> {
  const handler = handlers.get('worktree:reveal');
  if (!handler) throw new Error('worktree:reveal handler not registered');
  return Promise.resolve(handler({}, req));
}

function callSuggestName(req: unknown): Promise<unknown> {
  const handler = handlers.get('worktree:suggest-name');
  if (!handler) throw new Error('worktree:suggest-name handler not registered');
  return Promise.resolve(handler({}, req));
}

async function callDetectCwd(req: unknown): Promise<unknown> {
  const handler = handlers.get('worktree:detect-cwd');
  if (!handler) throw new Error('worktree:detect-cwd handler not registered');
  return handler({}, req);
}

describe('worktree:detect-cwd IPC contract', () => {
  it.each([true, false])('preserves successful probe responses (inside worktree: %s)', async (inside) => {
    const cwd = path.resolve('/tmp/worktree');
    const response = { isGitRepo: inside, isInsideWorktree: inside, gitInstalled: true };
    detectCwdMock.mockResolvedValue(response);
    await expect(callDetectCwd({ cwd })).resolves.toEqual(response);
    expect(detectCwdMock).toHaveBeenCalledExactlyOnceWith(cwd);
  });

  it('disables safe.directory repair when invoked over device-link', async () => {
    const { runDeviceLinkInvokeContext } = await import('../device-link/invoke-context');
    const cwd = path.resolve('/tmp/worktree');
    const response = { isGitRepo: false, isInsideWorktree: false, gitInstalled: true };
    detectCwdMock.mockResolvedValue(response);
    await expect(runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone', channel: 'worktree:detect-cwd', controllerPlatform: 'ios' },
      () => callDetectCwd({ cwd }),
    )).resolves.toEqual(response);
    expect(detectCwdMock).toHaveBeenCalledExactlyOnceWith(cwd, { repairSafeDirectory: false });
  });

  it.each(['timeout', 'unexpected'])('encodes %s failures without leaking raw Git details', async (kind) => {
    const { GitExecError } = await import('../worktree/gitExec');
    const cwd = path.resolve('/private/worktree');
    const rawError = kind === 'timeout'
      ? new GitExecError({
          args: ['rev-parse'], exitCode: null, timedOut: true,
          stdout: 'private output', stderr: `probe stalled in ${cwd}`,
        })
      : new Error(`failed in ${cwd}`);
    detectCwdMock.mockRejectedValue(rawError);

    const error = await callDetectCwd({ cwd }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: 'INTERNAL' });
    const serialized = new Error(`Error invoking remote method 'worktree:detect-cwd': ${(error as Error).toString()}`);
    expect(extractIpcError(serialized)).toEqual({
      code: 'INTERNAL', message: 'Worktree directory probe failed',
    });
    expect(serialized.message).not.toContain(cwd);
    expect(serialized.message).not.toContain('rev-parse');
    expect(serialized.message).not.toContain('private output');
  });
});

describe('worktree:suggest-name IPC contract', () => {
  it('wraps the generated name in the declared response shape', async () => {
    suggestNameMock.mockResolvedValue('pensive-lederberg');

    await expect(callSuggestName({ baseRepo: '/repo' })).resolves.toEqual({
      name: 'pensive-lederberg',
    });
    expect(suggestNameMock).toHaveBeenCalledWith('/repo');
  });
});

describe('worktree:reveal whitelist (I-3 fix)', () => {
  it('rejects requests for paths NOT in worktreeStore.getAllPaths()', async () => {
    const managed = path.resolve('/tmp/repo/.xdt-worktrees/jolly-turing');
    const evil = path.resolve('/etc/passwd');
    getAllPathsMock.mockReturnValue([managed]);

    const resp = (await callReveal({ path: evil })) as {
      ok: boolean;
      error?: { kind: string; message: string };
    };

    expect(resp.ok).toBe(false);
    expect(resp.error?.kind).toBe('unknown');
    expect(resp.error?.message).toMatch(/not in managed worktrees/i);
    expect(showItemInFolderMock).not.toHaveBeenCalled();
  });

  it('accepts requests for paths IN the whitelist and forwards to shell.showItemInFolder', async () => {
    const managed = path.resolve('/tmp/repo/.xdt-worktrees/jolly-turing');
    getAllPathsMock.mockReturnValue([managed]);

    const resp = (await callReveal({ path: managed })) as { ok: boolean };

    expect(resp.ok).toBe(true);
    expect(showItemInFolderMock).toHaveBeenCalledTimes(1);
    expect(showItemInFolderMock).toHaveBeenCalledWith(managed);
  });

  it('rejects malformed requests (missing/non-string path)', async () => {
    getAllPathsMock.mockReturnValue([]);
    const resp = (await callReveal({})) as { ok: boolean; error?: { kind: string } };
    expect(resp.ok).toBe(false);
    expect(resp.error?.kind).toBe('unknown');
    expect(showItemInFolderMock).not.toHaveBeenCalled();
  });
});

describe('worktree:list-branches optional remote group', () => {
  it.each([false, true])('preserves local branches when remote lookup fails: %s', async (fails) => {
    const baseRepo = path.resolve('/repo');
    const local = { branches: ['main'], current: 'main' };
    listBranchesMock.mockResolvedValue(local);
    if (fails) readOriginDefaultBranchMock.mockRejectedValue(new Error('Git timed out'));
    else readOriginDefaultBranchMock.mockResolvedValue('refs/remotes/origin/main');
    const result = await handlers.get('worktree:list-branches')!({}, { baseRepo });
    expect(result).toEqual({ ...local, remoteDefaultBranch: fails ? undefined : 'refs/remotes/origin/main' });
    expect(listBranchesMock).toHaveBeenCalledExactlyOnceWith(baseRepo);
    expect(readOriginDefaultBranchMock).toHaveBeenCalledExactlyOnceWith(baseRepo);
  });
});
