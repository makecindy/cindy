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

function makeSnapshot(generation: number): DeviceTerminalSnapshot {
  return {
    generation,
    target: { deviceId: 'dev-1', name: `host-${generation}`, alias: `host-${generation}` },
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

  it('keeps the exited state when ssh ends before start resolves, on first launch and on reconnect', async () => {
    const starts: Array<() => void> = [];
    const start = vi.fn(() => new Promise<void>((resolve) => starts.push(resolve)));
    window.electronAPI.deviceTerminal.start = start;
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    expect(start).toHaveBeenCalledTimes(1);

    const exitThenResolve = async (attempt: number) => {
      onDataListener?.({ generation: 1, chunk: `refused-${attempt}` });
      await act(async () => onExitListener?.({ generation: 1, exit: { code: 255, signal: null } }));
      expect(screen.getByRole('status').textContent).toContain('deviceTerminal.disconnected');
      await act(async () => starts[attempt]!());
      expect(screen.getByRole('status').textContent).toContain('deviceTerminal.disconnected');
      expect(terminalMocks.instances[0]!.write).toHaveBeenCalledWith(`refused-${attempt}`);
    };

    await exitThenResolve(0);
    fireEvent.click(screen.getByRole('button'));
    expect(start).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).toBeNull();
    await exitThenResolve(1);
  });

  it('shows no exit notice while a session stays connected and reports its later exit', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    expect(terminalMocks.instances[0]!.focus).toHaveBeenCalledTimes(1);
    onDataListener?.({ generation: 1, chunk: 'Welcome' });
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => onExitListener?.({ generation: 1, exit: { code: 0, signal: null } }));
    expect(screen.getByRole('status').textContent).toContain('deviceTerminal.ended');
  });

  it('on macOS copies on Cmd+C (and Cmd+Ctrl+C) with selection and lets Ctrl+C reach xterm', async () => {
    const clipboardWriteText = vi.fn(async () => undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    });
    (window.electronAPI as unknown as { platform?: string }).platform = 'darwin';
    try {
      render(<DeviceTerminalWindow />);
      await act(async () => {});
      const term = terminalMocks.instances[0]!;
      term.hasSelection.mockReturnValue(true);
      term.getSelection.mockReturnValue('remote-output');
      const keyHandler = term.attachCustomKeyEventHandler.mock.calls[0]?.[0] as
        | ((event: KeyboardEvent) => boolean)
        | undefined;
      expect(keyHandler).toBeTypeOf('function');

      const cmdC = new KeyboardEvent('keydown', { key: 'c', metaKey: true, cancelable: true });
      expect(keyHandler!(cmdC)).toBe(false);
      expect(cmdC.defaultPrevented).toBe(true);
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      expect(clipboardWriteText).toHaveBeenCalledWith('remote-output');

      const ctrlC = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
      expect(keyHandler!(ctrlC)).toBe(true);
      expect(ctrlC.defaultPrevented).toBe(false);
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);

      const cmdCtrlC = new KeyboardEvent('keydown', {
        key: 'c',
        metaKey: true,
        ctrlKey: true,
        cancelable: true,
      });
      expect(keyHandler!(cmdCtrlC)).toBe(false);
      expect(cmdCtrlC.defaultPrevented).toBe(true);
      expect(clipboardWriteText).toHaveBeenCalledTimes(2);
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it.each(['win32', 'linux'] as const)(
    'on %s copies on Ctrl+C (and Meta+C) with selection and passes Ctrl+C through without selection',
    async (platform) => {
      const clipboardWriteText = vi.fn(async () => undefined);
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: clipboardWriteText },
      });
      (window.electronAPI as unknown as { platform?: string }).platform = platform;
      try {
        render(<DeviceTerminalWindow />);
        await act(async () => {});
        const term = terminalMocks.instances[0]!;
        term.hasSelection.mockReturnValue(true);
        term.getSelection.mockReturnValue('remote-output');
        const keyHandler = term.attachCustomKeyEventHandler.mock.calls[0]?.[0] as
          | ((event: KeyboardEvent) => boolean)
          | undefined;
        expect(keyHandler).toBeTypeOf('function');

        const ctrlCSelected = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
        expect(keyHandler!(ctrlCSelected)).toBe(false);
        expect(ctrlCSelected.defaultPrevented).toBe(true);
        expect(clipboardWriteText).toHaveBeenCalledTimes(1);

        const metaCSelected = new KeyboardEvent('keydown', { key: 'c', metaKey: true, cancelable: true });
        expect(keyHandler!(metaCSelected)).toBe(false);
        expect(metaCSelected.defaultPrevented).toBe(true);
        expect(clipboardWriteText).toHaveBeenCalledTimes(2);

        term.hasSelection.mockReturnValue(false);
        const ctrlCUnselected = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
        expect(keyHandler!(ctrlCUnselected)).toBe(true);
        expect(ctrlCUnselected.defaultPrevented).toBe(false);
        expect(clipboardWriteText).toHaveBeenCalledTimes(2);
      } finally {
        if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
        else delete (navigator as { clipboard?: unknown }).clipboard;
      }
    },
  );
});
