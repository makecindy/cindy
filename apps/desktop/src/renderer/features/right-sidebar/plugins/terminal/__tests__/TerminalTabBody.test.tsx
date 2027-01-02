// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TabKindHostContext } from '../../../types';
import type { TerminalCreateResult, TerminalExitEvent } from '@/../shared/terminal-bridge';

const fit = vi.fn();
let onExitHandler: ((event: unknown) => void) | undefined;
let onRecoverHandler: ((event: { id: string }) => void) | undefined;
const resize = vi.fn(async () => undefined);
const entry = {
  terminal: {
    options: {
      fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", "Courier New", monospace',
      fontSize: 13,
    },
    cols: 80,
    rows: 24,
    element: undefined,
    open: vi.fn(),
    onData: vi.fn(() => ({ dispose: vi.fn() })),
    write: vi.fn(),
    focus: vi.fn(),
  },
  fitAddon: { fit },
  lastSize: { cols: 80, rows: 24 },
  ptyAttached: true,
  needsHostRestore: false,
  output: undefined as XtermEntry['output'],
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (
      options ? `${key} ${JSON.stringify(options)}` : key
    ),
  }),
}));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => null }));
vi.mock('../lib/xtermPool', () => ({
  receiveXtermExit: () => true,
  getOrCreateXterm: () => entry,
  detachXterm: vi.fn(),
  getXtermExit: vi.fn(() => null),
  setXtermExit: vi.fn(),
  onXtermExit: vi.fn(() => () => undefined),
  restartXterm: (params: Parameters<typeof window.electronAPI.terminal.create>[0]) => window.electronAPI.terminal.restart(params.id),
  attachXterm: (params: Parameters<typeof window.electronAPI.terminal.create>[0]) => window.electronAPI.terminal.create(params),
  recoverHostXterm: vi.fn(),
  restoreHostXterm: vi.fn(),
}));

import { TerminalTabBody } from '../TerminalTabBody';
import { detachXterm, getXtermExit, onXtermExit, recoverHostXterm, restoreHostXterm } from '../lib/xtermPool';
import { markPtyDetached, xtermEntries, type XtermEntry } from '../lib/xtermEntries';

class TestResizeObserver {
  static callback: ResizeObserverCallback | null = null;
  constructor(callback: ResizeObserverCallback) {
    TestResizeObserver.callback = callback;
  }
  observe() {}
  disconnect() {}
  unobserve() {}
}

function makeContext(overrides: Partial<TabKindHostContext> = {}): TabKindHostContext {
  return {
    tabId: 'terminal-1',
    sessionId: 'session-1',
    workdir: '/workspace',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: vi.fn(() => vi.fn()),
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(detachXterm).mockClear();
  vi.mocked(getXtermExit).mockReturnValue(null);
  vi.mocked(onXtermExit).mockReset();
  vi.mocked(onXtermExit).mockReturnValue(() => undefined);
  entry.ptyAttached = true;
  entry.needsHostRestore = false;
  entry.output = undefined;
  vi.mocked(restoreHostXterm).mockReset();
  fit.mockClear();
  resize.mockClear();
  entry.terminal.open.mockClear();
  entry.terminal.onData.mockClear();
  onExitHandler = undefined;
  onRecoverHandler = undefined;
  vi.mocked(recoverHostXterm).mockReset();
  entry.terminal.cols = 80;
  entry.terminal.rows = 24;
  entry.lastSize = { cols: 80, rows: 24 };
  TestResizeObserver.callback = null;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480);
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      terminal: {
        create: vi.fn(async () => ({ shellId: 'zsh', shellDisplayName: 'zsh' })),
        resize,
        restart: vi.fn(),
        write: vi.fn(),
        onData: vi.fn(() => vi.fn()),
        onExit: vi.fn((handler: (event: unknown) => void) => { onExitHandler = handler; return vi.fn(); }),
        onRecover: vi.fn((handler: (event: { id: string }) => void) => { onRecoverHandler = handler; return vi.fn(); }),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  xtermEntries.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});


describe('TerminalTabBody terminal capacity', () => {
  it.each([
    'TERMINAL_JOB_LIMIT',
    'Error invoking remote method \'terminal:create\': Error: {"error":"internal_error","message":"TERMINAL_JOB_LIMIT"}',
  ])('shows a capacity message and retries creation after %s', async (message) => {
    entry.ptyAttached = false;
    const create = vi.mocked(window.electronAPI.terminal.create);
    create.mockRejectedValueOnce(new Error(message));
    render(<TerminalTabBody state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }} ctx={makeContext()} active />);

    expect(await screen.findByText(/^rightSidebar\.terminal\.capacityReached/)).toBeTruthy();
    expect(screen.queryByText(/TERMINAL_JOB_LIMIT/)).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' })));
    expect(create).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/^rightSidebar\.terminal\.capacityReached/)).toBeNull();
  });
});

describe('TerminalTabBody exit display', () => {
  it('keeps the same tab retryable through repeated capacity errors and clears the hint on success', async () => {
    entry.ptyAttached = false;
    const create = vi.mocked(window.electronAPI.terminal.create);
    const limit = new Error("Error invoking remote method 'terminal:create': Error: [TERMINAL_JOB_LIMIT] The Host request failed");
    create.mockRejectedValueOnce(limit).mockRejectedValueOnce(limit);
    const ctx = makeContext();
    render(<TerminalTabBody state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }} ctx={ctx} active />);

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await screen.findByText('ipcError.TERMINAL_JOB_LIMIT {"detail":""}')).toBeTruthy();
      expect(ctx.patchState).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' })));
    }
    expect(create.mock.calls.map(([params]) => params.id)).toEqual([ctx.tabId, ctx.tabId, ctx.tabId]);
    expect(entry.ptyAttached).toBe(true);
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  });

  it('offers a non-destructive retry when the reconnect read fails', async () => {
    const ctx = makeContext();
    const exit = { code: 4, signal: null };
    vi.mocked(recoverHostXterm).mockRejectedValueOnce(new Error('disconnected')).mockImplementationOnce(async () => {
      vi.mocked(getXtermExit).mockReturnValue(exit);
      return { generation: 'current', chunks: [], cursor: 0, hasMore: false, resetRequired: false, exit };
    });
    render(<TerminalTabBody state={{ created: true, exited: null, title: '', shellId: 'zsh', shellDisplayName: 'zsh' }} ctx={ctx} active />);
    await act(async () => onRecoverHandler?.({ id: ctx.tabId }));
    const retry = screen.getByRole('button', { name: 'commonUi.retry' });
    await act(async () => fireEvent.click(retry));
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' })).toBeTruthy();
    expect(window.electronAPI.terminal.restart).not.toHaveBeenCalled();
    expect(ctx.patchState).toHaveBeenCalledWith({ exited: exit });
  });
  it.each([
    [{ code: 1, signal: '0' }, 'rightSidebar.terminal.processExited', { code: 1 }],
    [{ code: null, signal: '9' }, 'rightSidebar.terminal.processKilled', { signal: '9' }],
  ])('distinguishes exit code from a real signal: %o', async (exit, messageKey, interpolation) => {
    render(
      <TerminalTabBody
        state={{ created: true, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={makeContext()}
        active
      />,
    );

    await waitFor(() => expect(onExitHandler).toBeTypeOf('function'));
    await act(async () => {
      onExitHandler?.({ id: 'terminal-1', exit });
    });
    expect(screen.getByText(`${messageKey} ${JSON.stringify(interpolation)}`)).toBeTruthy();
  });
});

describe('TerminalTabBody sidebar visibility', () => {
  it('shows the restored exit when restart rejects after the view remounts', async () => {
    const oldExit = { code: 0, signal: null };
    const listeners = new Set<(exit: TerminalExitEvent['exit']) => void>();
    vi.mocked(onXtermExit).mockImplementation((_id, listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    let reject!: (error: Error) => void;
    vi.mocked(window.electronAPI.terminal.restart).mockReturnValue(new Promise((_yes, no) => { reject = no; }));
    const ctx = makeContext();
    const state = { created: true, exited: null, title: '', shellId: '', shellDisplayName: '' };
    const original = render(<TerminalTabBody state={{ ...state, exited: oldExit }} ctx={ctx} active />);
    fireEvent.click(screen.getByText('rightSidebar.terminal.restart'));
    original.unmount();
    const replacement = render(<TerminalTabBody state={state} ctx={ctx} active />);
    expect(screen.queryByText('rightSidebar.terminal.restart')).toBeNull();
    await act(async () => {
      for (const listener of listeners) listener(oldExit);
      reject(new Error('spawn failed'));
    });
    expect(screen.getByText('rightSidebar.terminal.restart')).toBeTruthy();
    expect(window.electronAPI.terminal.create).not.toHaveBeenCalled();
    replacement.unmount();
    expect(listeners.size).toBe(0);
  });

  it('reconciles an old exit after a window handoff before accepting input', async () => {
    const oldExit = { code: 0, signal: null };
    vi.mocked(getXtermExit).mockReturnValue(oldExit);
    entry.ptyAttached = false;
    render(<TerminalTabBody state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }} ctx={makeContext()} active />);
    await waitFor(() => expect(window.electronAPI.terminal.create).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText('rightSidebar.terminal.restart')).toBeNull());
    expect(entry.ptyAttached).toBe(true);
    expect(window.electronAPI.terminal.restart).not.toHaveBeenCalled();
  });

  it('retains the restart action when handoff confirms the PTY is still exited', async () => {
    vi.mocked(getXtermExit).mockReturnValue({ code: 0, signal: null });
    entry.ptyAttached = false;
    vi.mocked(window.electronAPI.terminal.create).mockRejectedValueOnce(new Error('terminal session already exists (exited): terminal-1'));
    render(<TerminalTabBody state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }} ctx={makeContext()} active />);
    await waitFor(() => expect(entry.ptyAttached).toBe(true));
    expect(screen.getByText('rightSidebar.terminal.restart')).toBeTruthy();
    expect(window.electronAPI.terminal.create).toHaveBeenCalledOnce();
    expect(screen.queryByText('rightSidebar.terminal.spawnFailed')).toBeNull();
  });

  it('hides an old restart action during fresh-window Host attach and clears the persisted exit', async () => {
    const response = Promise.withResolvers<TerminalCreateResult>();
    const ctx = makeContext();
    entry.ptyAttached = false;
    vi.mocked(window.electronAPI.terminal.create).mockReturnValue(response.promise);
    render(<TerminalTabBody state={{ created: true, exited: { code: null, signal: null }, title: '', shellId: 'zsh', shellDisplayName: 'zsh' }} ctx={ctx} active />);
    expect(window.electronAPI.terminal.create).toHaveBeenCalledOnce();
    expect(screen.queryByText('rightSidebar.terminal.restart')).toBeNull();
    await act(async () => {
      entry.output = { generation: 'live', cursor: 0 };
      response.resolve({ generation: 'live', shellId: 'zsh', shellDisplayName: 'zsh', pid: 42 });
    });
    expect(ctx.patchState).toHaveBeenCalledExactlyOnceWith({ created: true, shellId: 'zsh', shellDisplayName: 'zsh', exited: null });
    expect(window.electronAPI.terminal.restart).not.toHaveBeenCalled();
  });

  it('does not fit or resize the PTY while the sidebar is collapsed, then refits when visible', () => {
    const ctx = makeContext();
    const view = render(
      <TerminalTabBody
        state={{ created: true, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={ctx}
        active
        shellVisible={false}
      />,
    );

    TestResizeObserver.callback?.([], {} as ResizeObserver);
    expect(fit).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();

    entry.terminal.cols = 100;
    view.rerender(
      <TerminalTabBody
        state={{ created: true, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={ctx}
        active
        shellVisible
      />,
    );

    expect(fit).toHaveBeenCalled();
    expect(resize).toHaveBeenCalledWith('terminal-1', 100, 24);
  });

  it('pushes the measured grid after an initially zero-sized terminal becomes visible', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(0);
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0);
    render(<TerminalTabBody state={{ created: true, exited: null, title: '', shellId: '', shellDisplayName: '' }} ctx={makeContext()} active />);
    expect(resize).not.toHaveBeenCalled();
    width.mockReturnValue(800);
    height.mockReturnValue(480);
    entry.terminal.cols = 120;
    entry.terminal.rows = 40;
    act(() => TestResizeObserver.callback?.([], {} as ResizeObserver));
    expect(resize).toHaveBeenCalledWith('terminal-1', 120, 40);
  });

  it('reattaches a yielded terminal only when its retained body becomes visible', async () => {
    const ctx = makeContext();
    const state = { created: true, exited: null, title: '', shellId: '', shellDisplayName: '' };
    const create = window.electronAPI.terminal.create;
    xtermEntries.set(ctx.tabId, entry as unknown as XtermEntry);
    const view = render(<TerminalTabBody state={state} ctx={ctx} active />);
    expect(create).not.toHaveBeenCalled();

    markPtyDetached(ctx.tabId);
    view.rerender(<TerminalTabBody state={state} ctx={ctx} active shellVisible={false} />);
    view.rerender(<TerminalTabBody state={state} ctx={ctx} active={false} />);
    expect(create).not.toHaveBeenCalled();

    view.rerender(<TerminalTabBody state={state} ctx={ctx} active />);
    await waitFor(() => expect(entry.ptyAttached).toBe(true));
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ctx.tabId }));
    expect(window.electronAPI.terminal.restart).not.toHaveBeenCalled();
    expect(entry.terminal.open).toHaveBeenCalledOnce();

    view.rerender(<TerminalTabBody state={state} ctx={ctx} active shellVisible={false} />);
    view.rerender(<TerminalTabBody state={state} ctx={ctx} active />);
    expect(create).toHaveBeenCalledOnce();
  });

  it('keeps a pending attach through an ordinary collapse and reopen', async () => {
    const ctx = makeContext();
    const state = { created: false, exited: null, title: '', shellId: '', shellDisplayName: '' };
    const result = { shellId: 'zsh' as const, shellDisplayName: 'zsh', pid: 42 };
    let resolveAttach!: (value: typeof result) => void;
    const create = vi.mocked(window.electronAPI.terminal.create);
    create.mockReturnValueOnce(new Promise(resolve => { resolveAttach = resolve; }));
    entry.ptyAttached = false;
    const view = render(<TerminalTabBody state={state} ctx={ctx} active />);

    view.rerender(<TerminalTabBody state={state} ctx={ctx} active shellVisible={false} />);
    view.rerender(<TerminalTabBody state={state} ctx={ctx} active />);
    expect(create).toHaveBeenCalledOnce();

    view.rerender(<TerminalTabBody state={state} ctx={ctx} active shellVisible={false} />);
    await act(async () => resolveAttach(result));
    expect(ctx.patchState).toHaveBeenCalledWith(expect.objectContaining({
      created: true, shellDisplayName: 'zsh',
    }));
  });

  it('releases an exited hidden view and restores it without creating a new PTY', () => {
    const ctx = makeContext();
    const state = { created: true, exited: { code: 0, signal: null }, title: '', shellId: '', shellDisplayName: '' };
    const view = render(<TerminalTabBody state={state} ctx={ctx} active shellVisible />);
    view.rerender(<TerminalTabBody state={state} ctx={ctx} active shellVisible={false} />);
    expect(detachXterm).toHaveBeenCalledWith('terminal-1');
    view.rerender(<TerminalTabBody state={state} ctx={ctx} active shellVisible />);
    expect(entry.terminal.open).toHaveBeenCalledTimes(2);
    expect(window.electronAPI.terminal.create).not.toHaveBeenCalled();
  });

  it('keeps the runtime exit when the parent hydrates away its exit patch', () => {
    let onExit!: (event: TerminalExitEvent) => void;
    vi.mocked(window.electronAPI.terminal.onExit).mockImplementation(listener => {
      onExit = listener;
      return vi.fn();
    });
    const state = { created: false, exited: null, title: '', shellId: '', shellDisplayName: '' };
    const ctx = makeContext();
    const view = render(<TerminalTabBody state={state} ctx={ctx} active />);
    act(() => onExit({ id: ctx.tabId, exit: { code: 0, signal: null } }));
    view.rerender(<TerminalTabBody state={{ ...state }} ctx={ctx} active />);
    expect(screen.getByText('rightSidebar.terminal.restart')).toBeTruthy();
    expect(window.electronAPI.terminal.create).not.toHaveBeenCalled();
  });

  it('drops an already queued fit when the sidebar collapses before its animation frame', () => {
    let frame: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    const ctx = makeContext();
    const view = render(
      <TerminalTabBody
        state={{ created: true, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={ctx}
        active
        shellVisible
      />,
    );

    entry.terminal.cols = 2;
    view.rerender(
      <TerminalTabBody
        state={{ created: true, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={ctx}
        active
        shellVisible={false}
      />,
    );
    frame?.(0);

    expect(resize).not.toHaveBeenCalled();
  });
});

describe('TerminalTabBody remote ownership', () => {
  it('continues to create a PTY for a confirmed local session', async () => {
    entry.ptyAttached = false;
    render(
      <TerminalTabBody
        state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={makeContext()}
        active
      />,
    );

    await waitFor(() => expect(window.electronAPI.terminal.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'terminal-1', cwd: '/workspace' }),
    ));
  });

  it('creates the local PTY after device-link ownership resolves from unknown to local', async () => {
    entry.ptyAttached = false;
    const unresolvedContext = makeContext({ deviceLinkDeviceId: undefined });
    const state = { created: false, exited: null, title: '', shellId: '', shellDisplayName: '' };
    const view = render(<TerminalTabBody state={state} ctx={unresolvedContext} active />);

    expect(screen.getByText('rightSidebar.terminal.remoteUnavailableTitle')).toBeTruthy();
    expect(window.electronAPI.terminal.create).not.toHaveBeenCalled();

    view.rerender(
      <TerminalTabBody
        state={state}
        ctx={{ ...unresolvedContext, deviceLinkDeviceId: null }}
        active
      />,
    );

    await waitFor(() => expect(window.electronAPI.terminal.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'terminal-1', cwd: '/workspace' }),
    ));
    expect(screen.queryByText('rightSidebar.terminal.remoteUnavailableTitle')).toBeNull();
  });

  it.each([
    ['an SSH session', { remoteHostId: 'ssh-host-1', deviceLinkDeviceId: null }],
    ['a device-link session', { remoteHostId: null, deviceLinkDeviceId: 'device-1' }],
    ['unresolved device-link ownership', { remoteHostId: null, deviceLinkDeviceId: undefined }],
  ])('fails closed for %s without creating a local PTY', (_label, ownership) => {
    const ctx = makeContext(ownership);
    render(
      <TerminalTabBody
        state={{ created: false, exited: null, title: '', shellId: '', shellDisplayName: '' }}
        ctx={ctx}
        active
      />,
    );

    expect(screen.getByText('rightSidebar.terminal.remoteUnavailableTitle')).toBeTruthy();
    expect(screen.getByText('rightSidebar.terminal.remoteUnavailableDescription')).toBeTruthy();
    expect(window.electronAPI.terminal.create).not.toHaveBeenCalled();
    expect(entry.terminal.open).not.toHaveBeenCalled();
  });
});

describe('TerminalTabBody lost terminal output', () => {
  const lost = "Error invoking remote method 'terminal:read': Error: [TERMINAL_NOT_FOUND] The Host request failed";
  const state = { created: true, exited: null, title: '', shellId: 'zsh', shellDisplayName: 'zsh' };
  const paths = ['recover', 'restore', 'attach replay'] as const;

  async function fail(path: (typeof paths)[number], error: Error) {
    if (path === 'recover') vi.mocked(recoverHostXterm).mockRejectedValue(error);
    else entry.ptyAttached = false;
    if (path === 'restore') {
      entry.needsHostRestore = true;
      vi.mocked(restoreHostXterm).mockRejectedValue(error);
    }
    if (path === 'attach replay') {
      vi.mocked(window.electronAPI.terminal.create).mockResolvedValue({
        shellId: 'zsh', shellDisplayName: 'zsh', replayFailure: { error },
      } as unknown as TerminalCreateResult);
    }
    await act(async () => { render(<TerminalTabBody state={state} ctx={makeContext()} active />); });
    if (path === 'recover') await act(async () => onRecoverHandler?.({ id: 'terminal-1' }));
  }

  it.each(paths)('hides the lost-terminal code and keeps restart after %s', async (path) => {
    vi.mocked(window.electronAPI.terminal.restart).mockResolvedValue({ shellId: 'zsh', shellDisplayName: 'zsh' } as TerminalCreateResult);
    await fail(path, new Error(lost));
    expect(screen.getByText('rightSidebar.terminal.restoreFailed {"detail":""}')).toBeTruthy();
    expect(screen.queryByText(/TERMINAL_NOT_FOUND/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.terminal.restart' })));
    expect(window.electronAPI.terminal.restart).toHaveBeenCalledExactlyOnceWith('terminal-1');
  });

  it.each(paths.flatMap(path => ['disconnected', 'read failed near TERMINAL_NOT_FOUND'].map(message => [path, message] as const)))(
    'keeps replay retry after %s fails with %s', async (path, message) => {
      await fail(path, new Error(message));
      expect(screen.getByText('rightSidebar.terminal.restoreFailed {"detail":""}')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'commonUi.retry' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'rightSidebar.terminal.restart' })).toBeNull();
    },
  );

  it.each(['[TERMINAL_SPAWN_FAILED] demo', '[TERMINAL_NOT_FOUND] demo'])('keeps the start error for %s', async (message) => {
    entry.ptyAttached = false;
    vi.mocked(window.electronAPI.terminal.create).mockRejectedValue(new Error(message));
    await act(async () => { render(<TerminalTabBody state={state} ctx={makeContext()} active />); });
    expect(screen.getByText(`rightSidebar.terminal.spawnFailed ${JSON.stringify({ detail: message })}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'commonUi.retry' })).toBeTruthy();
  });
});
