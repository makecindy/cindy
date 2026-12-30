import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IpcMainInvokeEvent, WebContents } from 'electron';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  managerCreate: vi.fn(() => ({ shellId: 'bash', shellDisplayName: 'Bash', pid: 123 })),
  managerHas: vi.fn(() => true),
  managerRead: vi.fn(() => ({ generation: 'g1', chunks: [], cursor: 0, hasMore: false, resetRequired: false, exit: null })),
  probeAvailableShells: vi.fn(() => [{ id: 'bash', command: '/bin/bash', displayName: 'Bash', isAutoDetectTarget: true }]),
  getDefaultShellPref: vi.fn(() => 'bash' as const),
  setDefaultShellPref: vi.fn(),
  assertTrusted: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.ipcHandle },
}));

vi.mock('../../terminal/terminalService.desktop.js', () => ({
  getDesktopHostTerminalService: () => ({ bindUi: vi.fn(), manager: {
    create: mocks.managerCreate,
    has: mocks.managerHas,
    read: mocks.managerRead,
  } }),
}));

vi.mock('../../terminal/shellResolver.js', () => ({
  probeAvailableShells: mocks.probeAvailableShells,
}));

vi.mock('../../terminal/terminalPrefsStore.js', () => ({
  getDefaultShellPref: mocks.getDefaultShellPref,
  setDefaultShellPref: mocks.setDefaultShellPref,
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: mocks.assertTrusted,
}));

import { TERMINAL_INVOKE } from '../channels';
import { registerTerminalHandlers } from '../terminal-handlers';

type InvokeHandler = (event: IpcMainInvokeEvent, params: unknown) => unknown;

function createHandler(): InvokeHandler {
  const call = mocks.ipcHandle.mock.calls.find(([channel]) => channel === TERMINAL_INVOKE.CREATE);
  if (!call) throw new Error('terminal:create handler was not registered');
  return call[1] as InvokeHandler;
}

function invokeCreate(params: Record<string, unknown>): unknown {
  const sender = { isDestroyed: () => false } as unknown as WebContents;
  return createHandler()({ sender } as IpcMainInvokeEvent, params);
}

function invokeRead(...args: unknown[]): unknown {
  const call = mocks.ipcHandle.mock.calls.find(([channel]) => channel === TERMINAL_INVOKE.READ);
  if (!call) throw new Error('terminal:read handler was not registered');
  return (call[1] as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown)({} as IpcMainInvokeEvent, ...args);
}

describe('terminal CREATE shell preference', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assertTrusted.mockImplementation(() => undefined);
    registerTerminalHandlers();
  });

  it('checks the sender of every terminal channel before touching a session or preference', () => {
    mocks.assertTrusted.mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
    const handlers = new Map(mocks.ipcHandle.mock.calls.map(([channel, handler]) => [channel, handler]));
    expect([...handlers.keys()].sort()).toEqual(Object.values(TERMINAL_INVOKE).sort());
    const event = { sender: { isDestroyed: () => false } };
    for (const [channel, handler] of handlers) {
      const args = channel === TERMINAL_INVOKE.CREATE ? [{ id: 'terminal-1', cwd: '/tmp' }]
        : channel === TERMINAL_INVOKE.SET_DEFAULT_SHELL_PREF ? ['bash'] : ['terminal-1', 80, 24];
      expect(() => handler(event, ...args), channel).toThrow('PERMISSION_DENIED');
      expect(mocks.assertTrusted).toHaveBeenLastCalledWith(event);
    }
    for (const touched of [mocks.managerCreate, mocks.managerHas, mocks.managerRead,
      mocks.probeAvailableShells, mocks.getDefaultShellPref, mocks.setDefaultShellPref]) {
      expect(touched).not.toHaveBeenCalled();
    }
  });

  it('answers shell discovery and preference reads from the embedded Desktop services', () => {
    const handlers = new Map(mocks.ipcHandle.mock.calls.map(([channel, handler]) => [channel, handler]));
    expect(handlers.get(TERMINAL_INVOKE.LIST_AVAILABLE_SHELLS)({})).toEqual([
      { id: 'bash', command: '/bin/bash', displayName: 'Bash', isAutoDetectTarget: true },
    ]);
    expect(handlers.get(TERMINAL_INVOKE.GET_DEFAULT_SHELL_PREF)({})).toBe('bash');
    expect(mocks.probeAvailableShells).toHaveBeenCalledOnce();
    expect(mocks.getDefaultShellPref).toHaveBeenCalledOnce();
    expect(mocks.managerCreate).not.toHaveBeenCalled();
  });

  it('resolves an omitted shellPref from the persisted main-process default', () => {
    invokeCreate({ id: 'terminal-1', cwd: '/tmp' });

    expect(mocks.getDefaultShellPref).toHaveBeenCalledOnce();
    expect(mocks.managerCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'terminal-1', shellPref: 'bash' }),
    );
  });

  it.each(['auto', 'zsh', null] as const)(
    'preserves an explicit shellPref (%s) without reading the global default',
    (shellPref) => {
      invokeCreate({ id: 'terminal-explicit', cwd: '/tmp', shellPref });

      expect(mocks.getDefaultShellPref).not.toHaveBeenCalled();
      expect(mocks.managerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ shellPref }),
      );
    },
  );

  it('rejects an invalid explicit shellPref before spawning', () => {
    expect(() =>
      invokeCreate({ id: 'terminal-invalid', cwd: '/tmp', shellPref: 'not-a-shell' }),
    ).toThrow(/invalid shellPref/);
    expect(mocks.getDefaultShellPref).not.toHaveBeenCalled();
    expect(mocks.managerCreate).not.toHaveBeenCalled();
  });

  it('keeps embedded attach compatible with cursor zero', () => {
    expect(invokeRead('terminal-1', 0)).toEqual(expect.objectContaining({ generation: 'g1', cursor: 0 }));
    expect(mocks.managerRead).toHaveBeenCalledWith('terminal-1', 0, undefined);
  });
});
