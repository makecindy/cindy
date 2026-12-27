// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeviceTerminalSnapshot } from '@/../shared/deviceTerminal';

type Size = { cols: number; rows: number };

const layout = vi.hoisted(() => ({
  size: { cols: 80, rows: 24 },
  resizeListeners: new Set<(size: { cols: number; rows: number }) => void>(),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    loadAddon(addon: { activate?: (terminal: unknown) => void }) {
      addon.activate?.(this);
    }
    attachCustomKeyEventHandler() {}
    open() {}
    onData() {
      return { dispose() {} };
    }
    onResize(listener: (size: Size) => void) {
      layout.resizeListeners.add(listener);
      return { dispose: () => layout.resizeListeners.delete(listener) };
    }
    resize(cols: number, rows: number) {
      if (cols === this.cols && rows === this.rows) return;
      this.cols = cols;
      this.rows = rows;
      for (const listener of layout.resizeListeners) listener({ cols, rows });
    }
    write() {}
    reset() {}
    focus() {}
    dispose() {}
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    private terminal?: { resize(cols: number, rows: number): void };
    activate(terminal: { resize(cols: number, rows: number): void }) {
      this.terminal = terminal;
    }
    fit() {
      this.terminal?.resize(layout.size.cols, layout.size.rows);
    }
  },
}));

vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useMacFullscreen', () => ({
  useMacFullscreen: () => ({ isMac: false, isFullscreen: false }),
}));
vi.mock('@/features/right-sidebar/plugins/terminal/lib/useTerminalFontSettings', () => ({
  useTerminalFontSettings: () => ({ terminalFamily: 'monospace', terminalSize: 13 }),
}));
vi.mock('@/features/right-sidebar/plugins/terminal/lib/terminalFont', () => ({
  createTerminalFontController: () => ({ update() {}, flush: () => false, dispose() {} }),
}));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => null }));
vi.mock('@/i18n', () => ({ default: { changeLanguage: vi.fn(async () => undefined) } }));

import { DeviceTerminalWindow } from '../DeviceTerminalWindow';

function makeSnapshot(generation: number): DeviceTerminalSnapshot {
  return { generation, target: { deviceId: 'dev-1', name: 'host', alias: 'host' } };
}

describe('DeviceTerminalWindow size while starting', () => {
  let observers: Set<() => void>;
  let subscriptions: Set<string>;
  let starts: Array<{ generation: number; ready: () => void; fail: () => void }>;
  let remote: { generation: number; size: Size } | null;
  let resize: ReturnType<typeof vi.fn>;
  let activate: (snapshot: DeviceTerminalSnapshot) => void;

  function subscribe(name: string) {
    subscriptions.add(name);
    return () => {
      subscriptions.delete(name);
    };
  }

  function resizeWindow(cols: number, rows: number) {
    layout.size = { cols, rows };
    for (const notify of observers) notify();
  }

  beforeEach(() => {
    layout.size = { cols: 80, rows: 24 };
    layout.resizeListeners.clear();
    observers = new Set();
    subscriptions = new Set();
    starts = [];
    remote = null;
    resize = vi.fn((generation: number, cols: number, rows: number) => {
      if (remote?.generation === generation) remote.size = { cols, rows };
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly notify: () => void) {}
      observe() {
        observers.add(this.notify);
      }
      disconnect() {
        observers.delete(this.notify);
      }
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceTerminal: {
          state: async () => makeSnapshot(1),
          start: (generation: number, cols: number, rows: number) =>
            new Promise<void>((resolve, reject) => {
              starts.push({
                generation,
                ready: () => {
                  remote = { generation, size: { cols, rows } };
                  resolve();
                },
                fail: () => reject(new Error('SPAWN_FAILED')),
              });
            }),
          write: vi.fn(),
          resize,
          rendererReady: async () => undefined,
          presentationReady: async () => undefined,
          onActive: (listener: typeof activate) => {
            activate = listener;
            return subscribe('active');
          },
          onLocale: () => subscribe('locale'),
          onData: () => subscribe('data'),
          onExit: () => subscribe('exit'),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('applies the latest size once the remote terminal is ready', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    resizeWindow(100, 30);
    resizeWindow(120, 40);
    expect(remote).toBeNull();
    resize.mockClear();

    await act(async () => starts[0]!.ready());

    expect(remote).toEqual({ generation: 1, size: { cols: 120, rows: 40 } });
    expect(resize.mock.calls).toEqual([[1, 120, 40]]);

    resizeWindow(90, 28);
    expect(remote).toEqual({ generation: 1, size: { cols: 90, rows: 28 } });
    expect(resize).toHaveBeenCalledTimes(2);
  });

  it('sends no extra resize when the size at readiness matches the requested size', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    resizeWindow(120, 40);
    resizeWindow(80, 24);
    resize.mockClear();

    await act(async () => starts[0]!.ready());

    expect(remote).toEqual({ generation: 1, size: { cols: 80, rows: 24 } });
    expect(resize).not.toHaveBeenCalled();
  });

  it('applies a size changed while retrying after a failed start', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    resizeWindow(100, 30);
    resize.mockClear();
    await act(async () => starts[0]!.fail());
    expect(resize).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'deviceTerminal.retry' }));
    resizeWindow(120, 40);
    await act(async () => starts[1]!.ready());

    expect(remote).toEqual({ generation: 1, size: { cols: 120, rows: 40 } });
  });

  it('ignores readiness of a replaced session', async () => {
    render(<DeviceTerminalWindow />);
    await act(async () => {});
    await act(async () => activate(makeSnapshot(2)));
    resizeWindow(120, 40);
    resize.mockClear();

    await act(async () => starts[0]!.ready());
    expect(resize).not.toHaveBeenCalled();

    await act(async () => starts[1]!.ready());
    expect(resize.mock.calls).toEqual([[2, 120, 40]]);
  });

  it('releases listeners and sends nothing when closed before readiness', async () => {
    const view = render(<DeviceTerminalWindow />);
    await act(async () => {});
    expect(observers.size).toBe(1);
    expect(layout.resizeListeners.size).toBe(1);
    expect([...subscriptions].sort()).toEqual(['active', 'data', 'exit', 'locale']);
    resizeWindow(120, 40);
    resize.mockClear();

    view.unmount();
    expect(observers.size).toBe(0);
    expect(layout.resizeListeners.size).toBe(0);
    expect(subscriptions.size).toBe(0);

    await act(async () => starts[0]!.ready());
    resizeWindow(140, 50);
    expect(resize).not.toHaveBeenCalled();
  });
});
