// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeviceTerminalExit, DeviceTerminalSnapshot } from '@/../shared/deviceTerminal';
import {
  XTERM_WRITE_HIGH_WATERMARK_CHARS,
  XTERM_WRITE_RAF_FALLBACK_DELAY_MS,
} from '@/features/right-sidebar/plugins/terminal/lib/xtermPool';

const terminalMocks = vi.hoisted(() => ({
  instances: [] as Array<{
    cols: number;
    rows: number;
    options: Record<string, unknown>;
    loadAddon: ReturnType<typeof vi.fn>;
    attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    onData: ReturnType<typeof vi.fn>;
    onResize: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    hasSelection: ReturnType<typeof vi.fn>;
    getSelection: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    loadAddon = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    open = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    write = vi.fn();
    reset = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => '');
    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts };
      terminalMocks.instances.push(this);
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit = vi.fn();
  },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useMacFullscreen', () => ({
  useMacFullscreen: () => ({ isMac: false, isFullscreen: false }),
}));

vi.mock('@/features/right-sidebar/plugins/terminal/lib/useTerminalFontSettings', () => ({
  useTerminalFontSettings: () => ({ terminalFamily: 'monospace', terminalSize: 13 }),
}));

vi.mock('@/features/right-sidebar/plugins/terminal/lib/terminalFont', () => ({
  createTerminalFontController: () => ({ update: vi.fn(), flush: vi.fn(() => false), dispose: vi.fn() }),
}));

vi.mock('@/components/title-bar/WindowControls', () => ({
  WindowControls: () => null,
}));

vi.mock('@/components/ui/spinner', () => ({
  Spinner: () => null,
}));

vi.mock('@/i18n', () => ({
  default: { changeLanguage: vi.fn(async () => undefined) },
}));

import { DeviceTerminalWindow } from '../DeviceTerminalWindow';

function makeSnapshot(generation: number, tmuxScope?: string): DeviceTerminalSnapshot {
  return {
    generation,
    target: { deviceId: 'dev-1', name: `host-${generation}`, alias: `host-${generation}` },
    tmuxScope,
  };
}

describe('DeviceTerminalWindow frame write batching', () => {
  let onDataListener: ((event: { generation: number; chunk: string }) => void) | undefined;
  let onExitListener: ((event: { generation: number; exit: DeviceTerminalExit }) => void) | undefined;
  let onActiveListener: ((snapshot: DeviceTerminalSnapshot) => void) | undefined;
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }>;
  let cancelRaf: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    terminalMocks.instances.length = 0;
    onDataListener = undefined;
    onExitListener = undefined;
    onActiveListener = undefined;
    rafQueue = [];
    let nextRafId = 1;
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    }));
    cancelRaf = vi.fn((id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: vi.fn(async () => ({ success: true })),
        windowClose: vi.fn(),
        deviceTerminal: {
          state: vi.fn(async () => makeSnapshot(1)),
          start: vi.fn(async () => undefined),
          write: vi.fn(),
          resize: vi.fn(),
          rendererReady: vi.fn(async () => undefined),
          presentationReady: vi.fn(async () => undefined),
          onActive: vi.fn((cb: (snapshot: DeviceTerminalSnapshot) => void) => {
            onActiveListener = cb;
            return () => {};
          }),
          onLocale: vi.fn(() => () => {}),
          onData: vi.fn((cb: (event: { generation: number; chunk: string }) => void) => {
            onDataListener = cb;
            return () => {};
          }),
          onExit: vi.fn((cb: (event: { generation: number; exit: DeviceTerminalExit }) => void) => {
            onExitListener = cb;
            return () => {};
          }),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('batches 50x4KB single-frame chunks into one terminal.write with byte-exact content', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    const term = terminalMocks.instances[0]!;
    const expected: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const head = `pkt-${String(i).padStart(2, '0')}:`;
      const chunk = head + 'Z'.repeat(4096 - head.length);
      expected.push(chunk);
      onDataListener?.({ generation: 1, chunk });
    }
    expect(term.write).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    const frame = rafQueue.shift()!;
    frame.cb(16);
    expect(term.write).toHaveBeenCalledTimes(1);
    expect(term.write).toHaveBeenCalledWith(expected.join(''));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS * 2);
    expect(term.write).toHaveBeenCalledTimes(1);
  });

  it('flushes buffered output via bounded timer fallback when animation frames pause', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    const term = terminalMocks.instances[0]!;
    onDataListener?.({ generation: 1, chunk: '\u001b[6n' });
    expect(term.write).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    const staleFrame = rafQueue[0]!;
    vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS - 1);
    expect(term.write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(term.write).toHaveBeenCalledTimes(1);
    expect(term.write).toHaveBeenCalledWith('\u001b[6n');
    expect(cancelRaf).toHaveBeenCalledWith(staleFrame.id);
    expect(rafQueue).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    staleFrame.cb(100);
    expect(term.write).toHaveBeenCalledTimes(1);
  });

  it('flushes immediately at high-watermark, clears pending bytes before reset, flushes on exit, and cancels on unmount', async () => {
    const view = render(<DeviceTerminalWindow />);
    await act(async () => {});
    const term = terminalMocks.instances[0]!;

    const block = 'H'.repeat(4096);
    const needed = Math.ceil(XTERM_WRITE_HIGH_WATERMARK_CHARS / block.length);
    for (let i = 0; i < needed; i += 1) {
      onDataListener?.({ generation: 1, chunk: block });
    }
    expect(term.write).toHaveBeenCalledTimes(1);
    expect(term.write.mock.calls[0]?.[0]).toHaveLength(needed * block.length);
    expect(vi.getTimerCount()).toBe(0);
    term.write.mockClear();

    onDataListener?.({ generation: 1, chunk: 'stale-gen-1' });
    expect(rafQueue).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      onActiveListener?.(makeSnapshot(2));
    });
    expect(term.reset).toHaveBeenCalledTimes(2);
    expect(cancelRaf).toHaveBeenCalled();
    expect(rafQueue).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(term.write).not.toHaveBeenCalled();

    onDataListener?.({ generation: 2, chunk: 'final-tail-bytes' });
    expect(term.write).not.toHaveBeenCalled();
    await act(async () => {
      onExitListener?.({ generation: 2, exit: { code: 0, signal: null } });
    });
    expect(term.write).toHaveBeenCalledTimes(1);
    expect(term.write).toHaveBeenCalledWith('final-tail-bytes');
    expect(vi.getTimerCount()).toBe(0);
    term.write.mockClear();

    onDataListener?.({ generation: 2, chunk: 'before-unmount' });
    const pendingFrame = rafQueue[0];
    expect(pendingFrame).toBeDefined();
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(term.dispose).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    pendingFrame?.cb(32);
    vi.advanceTimersByTime(XTERM_WRITE_RAF_FALLBACK_DELAY_MS * 2);
    expect(term.write).not.toHaveBeenCalled();
  });

  it('persists tmux retention per device and applies it on the next start', async () => {
    const { unmount } = render(<DeviceTerminalWindow />);
    await act(async () => {});
    const api = window.electronAPI.deviceTerminal as unknown as { start: ReturnType<typeof vi.fn> };
    expect(api.start).toHaveBeenCalledWith(1, 80, 24, false);
    const toggle = screen.getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(window.localStorage.getItem('cindy.device-terminal.tmux.dev-1')).toBe('1');
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    api.start.mockClear();
    await act(async () => {
      onExitListener?.({ generation: 1, exit: { code: 0, signal: null } });
    });
    const reconnect = screen.getByText('deviceTerminal.reconnect').closest('button');
    expect(reconnect).not.toBeNull();
    await act(async () => {
      fireEvent.click(reconnect!);
    });
    expect(api.start).toHaveBeenCalledWith(1, 80, 24, true);

    unmount();
    api.start.mockClear();
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    expect(api.start).toHaveBeenCalledWith(1, 80, 24, true);
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('restarts a running session with the new tmux setting when toggled', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    const api = window.electronAPI.deviceTerminal as unknown as { start: ReturnType<typeof vi.fn> };
    expect(api.start).toHaveBeenCalledWith(1, 80, 24, false);
    api.start.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('switch'));
    });
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.start).toHaveBeenCalledWith(1, 80, 24, true);
  });

  it('disables the tmux switch while the session is starting', async () => {
    const api = window.electronAPI.deviceTerminal as unknown as { start: ReturnType<typeof vi.fn> };
    let release: (() => void) | undefined;
    api.start.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    const toggle = screen.getByRole('switch') as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(api.start).toHaveBeenCalledTimes(1);
    await act(async () => {
      release?.();
    });
    expect(toggle.disabled).toBe(false);
  });

  it('only persists the tmux setting when the session is not running', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    const api = window.electronAPI.deviceTerminal as unknown as { start: ReturnType<typeof vi.fn> };
    api.start.mockClear();
    await act(async () => {
      onExitListener?.({ generation: 1, exit: { code: 0, signal: null } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('switch'));
    });
    expect(api.start).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('cindy.device-terminal.tmux.dev-1')).toBe('1');
  });

  it('isolates tmux retention storage by tmuxScope', async () => {
    const api = window.electronAPI.deviceTerminal as unknown as {
      start: ReturnType<typeof vi.fn>;
      state: ReturnType<typeof vi.fn>;
    };
    api.state.mockResolvedValue(makeSnapshot(1, 'scope-a'));
    const first = render(<DeviceTerminalWindow />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByRole('switch'));
    });
    expect(window.localStorage.getItem('cindy.device-terminal.tmux.scope-a.dev-1')).toBe('1');
    expect(window.localStorage.getItem('cindy.device-terminal.tmux.dev-1')).toBeNull();
    first.unmount();

    api.state.mockResolvedValue(makeSnapshot(1, 'scope-b'));
    api.start.mockClear();
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(api.start).toHaveBeenCalledWith(1, 80, 24, false);
    expect(window.localStorage.getItem('cindy.device-terminal.tmux.scope-b.dev-1')).toBeNull();
  });

  it('detects a split tmux-missing marker, hides it from xterm, and shows feedback', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    const term = terminalMocks.instances[0]!;
    const marker = '\u001b]777;CINDY_TMUX_MISSING\u0007';
    await act(async () => {
      onDataListener?.({ generation: 1, chunk: marker.slice(0, 10) });
      onDataListener?.({ generation: 1, chunk: marker.slice(10) + 'tail' });
    });
    const frame = rafQueue.shift();
    expect(frame).toBeDefined();
    frame?.cb(16);
    expect(term.write).toHaveBeenCalledWith('tail');
    expect(term.write.mock.calls.some(([text]) => String(text).includes('CINDY_TMUX_MISSING'))).toBe(false);
    expect(screen.getByText('deviceTerminal.tmuxMissing')).toBeTruthy();

    await act(async () => {
      onExitListener?.({ generation: 1, exit: { code: 127, signal: null } });
    });
    expect(screen.getByText('deviceTerminal.tmuxMissing')).toBeTruthy();
    expect(screen.queryByText('deviceTerminal.disconnected')).toBeNull();
  });
});
