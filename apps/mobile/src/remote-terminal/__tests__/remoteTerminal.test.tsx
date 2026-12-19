// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  DL_REMOTE_TERMINAL_CHANNEL,
  type RemoteTerminalPushPayload,
} from '@cindy/device-link';
import {
  AnsiTerminalBuffer,
  TERMINAL_SHORTCUT_SEQUENCES,
  encodeCtrlKey,
} from '../terminalBuffer';
import { classifyRemoteTerminalError } from '../errorClassifier';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  clipboardText: 'echo pasted',
  params: { deviceId: 'pc-1', deviceName: 'Work Mac' } as Record<string, string>,
  eventListeners: new Set<(deviceId: string, payload: RemoteTerminalPushPayload) => void>(),
  disconnectListeners: new Set<(deviceId: string) => void>(),
  back: vi.fn(),
  platform: 'ios',
  screen: { width: 1200, height: 800 },
  viewportLayout: undefined as ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void) | undefined,
}));

vi.mock('react-native', async () => {
  const React = await import('react');
  const make = (tag: string) =>
    React.forwardRef((props: Record<string, unknown>, ref) => {
      const {
        children,
        onPress,
        onChangeText,
        onSubmitEditing,
        testID,
        accessibilityLabel,
        disabled,
        editable,
        value,
        placeholder,
      } = props;
      if (tag === 'input') {
        return React.createElement('input', {
          ref,
          'data-testid': testID,
          'aria-label': accessibilityLabel,
          disabled: editable === false,
          value: value ?? '',
          placeholder,
          onChange: (e: { target: { value: string } }) =>
            (onChangeText as ((v: string) => void) | undefined)?.(e.target.value),
          onKeyDown: (e: { key: string }) => {
            if (e.key === 'Enter') (onSubmitEditing as (() => void) | undefined)?.();
          },
        });
      }
      if (tag === 'button') {
        if (testID === 'remoteTerminal.viewport') {
          mocks.viewportLayout = props.onLayout as typeof mocks.viewportLayout;
        }
        return React.createElement(
          'button',
          {
            ref,
            'data-testid': testID,
            'data-hitslop': props.hitSlop !== undefined ? JSON.stringify(props.hitSlop) : undefined,
            'aria-label': accessibilityLabel,
            disabled: Boolean(disabled),
            onClick: () => {
              if (!disabled) (onPress as (() => void) | undefined)?.();
            },
          },
          children as React.ReactNode,
        );
      }
      return React.createElement(
        tag,
        { ref, 'data-testid': testID, 'aria-label': accessibilityLabel },
        children as React.ReactNode,
      );
    });
  return {
    Platform: { get OS() { return mocks.platform; }, select: (obj: Record<string, unknown>) => obj[mocks.platform] ?? obj.default },
    Dimensions: { get: () => mocks.screen },
    StyleSheet: {
      create: <T,>(s: T): T => s,
      hairlineWidth: 1,
    },
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => {} }),
    },
    View: make('div'),
    Text: make('span'),
    ScrollView: make('div'),
    KeyboardAvoidingView: make('div'),
    ActivityIndicator: make('div'),
    Pressable: make('button'),
    TextInput: make('input'),
  };
});

vi.mock('react-native-safe-area-context', async () => {
  const React = await import('react');
  return {
    SafeAreaView: ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
      React.createElement('div', { 'data-testid': testID }, children),
  };
});

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ back: mocks.back }),
}));

vi.mock('expo-clipboard', () => ({
  getStringAsync: vi.fn(async () => mocks.clipboardText),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('lucide-react-native', async () => {
  const React = await import('react');
  const icon = () => React.createElement('span');
  return {
    ArrowDown: icon,
    ArrowLeft: icon,
    ArrowRight: icon,
    ArrowUp: icon,
    ClipboardPaste: icon,
    CornerDownLeft: icon,
    Delete: icon,
    Eraser: icon,
    Lock: icon,
    Power: icon,
    RotateCw: icon,
    Terminal: icon,
  };
});

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke: mocks.invoke, status: 'online' }),
  subscribeRemoteTerminalEvent: (
    fn: (deviceId: string, payload: RemoteTerminalPushPayload) => void,
  ) => {
    mocks.eventListeners.add(fn);
    return () => mocks.eventListeners.delete(fn);
  },
  subscribeRemoteTerminalHostDisconnected: (fn: (deviceId: string) => void) => {
    mocks.disconnectListeners.add(fn);
    return () => mocks.disconnectListeners.delete(fn);
  },
}));

vi.mock('@/components/AppText', async () => {
  const React = await import('react');
  return {
    Text: ({ children, testID, style }: { children?: React.ReactNode; testID?: string; style?: unknown }) =>
      React.createElement(
        'span',
        { 'data-testid': testID, 'data-style': style !== undefined ? JSON.stringify(style) : undefined },
        children,
      ),
    TextInput: React.forwardRef(
      (
        {
          onChangeText,
          onKeyPress,
          onSubmitEditing,
          testID,
          accessibilityLabel,
          editable,
          value,
          placeholder,
          secureTextEntry,
        }: {
          onChangeText?: (v: string) => void;
          onKeyPress?: (e: { nativeEvent: { key: string } }) => void;
          onSubmitEditing?: () => void;
          testID?: string;
          accessibilityLabel?: string;
          editable?: boolean;
          value?: string;
          placeholder?: string;
          secureTextEntry?: boolean;
        },
        ref,
      ) =>
        React.createElement('input', {
          ref,
          type: secureTextEntry ? 'password' : 'text',
          'data-testid': testID,
          'aria-label': accessibilityLabel,
          disabled: editable === false,
          value: value ?? '',
          placeholder,
          onChange: (e: { target: { value: string } }) => onChangeText?.(e.target.value),
          onKeyDown: (e: { key: string }) => {
            onKeyPress?.({ nativeEvent: { key: e.key } });
            if (e.key === 'Enter') onSubmitEditing?.();
          },
        }),
    ),
  };
});

vi.mock('@/components/ErrorNotice', async () => {
  const React = await import('react');
  return {
    ErrorNotice: ({ message, children }: { message: string; children?: React.ReactNode }) =>
      React.createElement('div', { role: 'alert' }, message, children),
  };
});

vi.mock('@/components/MobilePrimitives', async () => {
  const React = await import('react');
  return {
    MainWindowActionButton: ({
      action,
    }: {
      action: { label: string; onPress: () => void; testID?: string };
    }) =>
      React.createElement(
        'button',
        { 'data-testid': action.testID, onClick: action.onPress },
        action.label,
      ),
  };
});

vi.mock('@/components/mobileInteractionStyles', () => ({
  mobileInteractionStyles: { pressed: {} },
}));

vi.mock('@/platform/chrome', async () => {
  const React = await import('react');
  return {
    simpleScreenSafeAreaEdges: () => ['top', 'bottom'],
    SimpleStackHeader: ({
      title,
      action,
      onBack,
      backTestID,
    }: {
      title: string;
      action?: { label: string; onPress: () => void; testID?: string };
      onBack?: () => void;
      backTestID?: string;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': 'header' },
        title,
        onBack ? React.createElement('button', { 'data-testid': backTestID, onClick: onBack }) : null,
        action
          ? React.createElement(
              'button',
              { 'data-testid': action.testID, onClick: action.onPress },
              action.label,
            )
          : null,
      ),
  };
});

vi.mock('@/utils/backGuard', () => ({
  goBackGuarded: () => mocks.back(),
}));

vi.mock('@/theme', async () => {
  const { lightColors, fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } =
    await import('@/theme/tokens');
  return {
    useTheme: () => ({ colors: lightColors, mode: 'light' }),
    useThemedStyles: (fn: (c: typeof lightColors) => unknown) => fn(lightColors),
    monoFont: 'monospace',
    fontWeight,
    iconSize,
    iconStroke,
    lineHeight,
    radius,
    spacing,
    typeScale,
  };
});

import RemoteTerminalScreen from '../RemoteTerminalScreen';

describe('AnsiTerminalBuffer & mobile key helpers', () => {
  it('parses ANSI SGR tones, split escapes, carriage returns, clear screen, and bounds scrollback', () => {
    const buf = new AnsiTerminalBuffer({ maxLines: 20, maxChars: 4096 });
    buf.append('\x1b[32mOK\x1b[0m\r\nprogress 10%\rprogress 100%\r\n');
    buf.append('\x1b[3');
    buf.append('1mERR\x1b[0m');
    const snap = buf.snapshot();
    expect(snap.lines[0]?.spans).toMatchObject([{ text: 'OK', tone: 'green' }]);
    expect(snap.lines[1]?.spans.map((s) => s.text).join('')).toBe('progress 100%');
    expect(snap.lines[2]?.spans).toMatchObject([{ text: 'ERR', tone: 'red' }]);

    for (let i = 0; i < 40; i += 1) buf.append(`\nline-${i}`);
    const bounded = buf.snapshot();
    expect(bounded.lines.length).toBeLessThanOrEqual(20);
    expect(bounded.truncated).toBe(true);
    expect(bounded.droppedLines).toBeGreaterThan(0);

    buf.append('\x1b[2Jfresh');
    expect(buf.plainText()).toBe('fresh');
  });

  it('bounds continuous single-line output and huge CSI cursor forward padding', () => {
    const buf = new AnsiTerminalBuffer({ maxLines: 20, maxChars: 4096 });
    for (let i = 0; i < 40; i += 1) {
      buf.append(`${String(i).padStart(2, '0')}${'x'.repeat(4094)}`);
    }
    const snap = buf.snapshot();
    expect(snap.truncated).toBe(true);
    expect(buf.plainText().length).toBeLessThanOrEqual(4096);
    expect(buf.plainText()).toContain('39xxxx');

    const padBuf = new AnsiTerminalBuffer({ maxLines: 20, maxChars: 4096 });
    padBuf.append('a\x1b[999999Cb');
    expect(padBuf.plainText().length).toBeLessThanOrEqual(4096);
  });

  it('tracks display column width for CJK and wide emoji across backspace, CSI, and erase', () => {
    const b1 = new AnsiTerminalBuffer();
    b1.append('A中\b\bZ');
    expect(b1.plainText()).toBe('AZ ');

    const b2 = new AnsiTerminalBuffer();
    b2.append('A中\b\b\x1b[KZ');
    expect(b2.plainText()).toBe('AZ');

    const b3 = new AnsiTerminalBuffer();
    b3.append('A中\b\b你');
    expect(b3.plainText()).toBe('A你');

    const b4 = new AnsiTerminalBuffer();
    b4.append('A🚀\x1b[2DZ');
    expect(b4.plainText()).toBe('AZ ');
  });

  it('encodes sticky Ctrl modifier keys cleanly', () => {
    expect(encodeCtrlKey('c')).toBe('\x03');
    expect(encodeCtrlKey('C')).toBe('\x03');
    expect(encodeCtrlKey('d')).toBe('\x04');
    expect(encodeCtrlKey('l')).toBe('\x0c');
    expect(encodeCtrlKey('z')).toBe('\x1a');
    expect(encodeCtrlKey('[')).toBe('\x1b');
    expect(encodeCtrlKey('ab')).toBeNull();
  });

  it('classifies protocol and transport errors accurately', () => {
    expect(classifyRemoteTerminalError(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'not allowed'))).toBe(
      'upgrade-required',
    );
    expect(classifyRemoteTerminalError(new Error('[REMOTE_TERMINAL_DISABLED] off'))).toBe('disabled');
    expect(classifyRemoteTerminalError(new DeviceLinkError('REMOTE_DISABLED', 'off'))).toBe(
      'remote-control-disabled',
    );
    expect(classifyRemoteTerminalError(new DeviceLinkError('ACCESS_REVOKED', 'revoked'))).toBe('revoked');
    expect(classifyRemoteTerminalError(new Error('[REMOTE_TERMINAL_LIMIT] full'))).toBe('limit');
    expect(classifyRemoteTerminalError(new DeviceLinkError('DEVICE_OFFLINE', 'offline'))).toBe('offline');
  });
});

describe('RemoteTerminalScreen', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.invoke.mockReset();
    mocks.back.mockClear();
    mocks.eventListeners.clear();
    mocks.disconnectListeners.clear();
    mocks.params = { deviceId: 'pc-1', deviceName: 'Work Mac' };
    mocks.platform = 'ios';
    mocks.screen = { width: 1200, height: 800 };
    mocks.viewportLayout = undefined;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('shows desktop upgrade prompt when older host returns CHANNEL_NOT_ALLOWED', async () => {
    mocks.invoke.mockRejectedValueOnce(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'not allowed'));

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('remoteTerminal.errors.upgradeRequired');
  });

  it('shows disabled prompt when target computer has Remote Terminal toggle off', async () => {
    mocks.invoke.mockResolvedValueOnce({ version: 1, enabled: false });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('remoteTerminal.errors.disabled');
  });

  it('streams output, dispatches shortcut keys & sticky Ctrl, handles exit/restart, and closes on unmount', async () => {
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
      if (req.op === 'open' || req.op === 'restart') {
        return {
          version: 1,
          sessionId: 'term_12345678',
          generation: req.op === 'restart' ? 'gen-2' : 'gen-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1001,
          cwd: '/Users/dev',
          cols: 80,
          rows: 24,
          cursor: 0,
          status: 'running',
          exit: null,
          reattached: false,
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    await act(async () => {
      for (const listener of mocks.eventListeners) {
        listener('pc-1', {
          sessionId: 'term_12345678',
          generation: 'gen-1',
          event: { type: 'data', seq: 1, chunk: 'dev@mac % ' },
        });
      }
    });
    expect(container.textContent).toContain('dev@mac %');

    const click = async (testId: string) => {
      const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
      expect(el).not.toBeNull();
      await act(async () => {
        el!.click();
      });
    };

    await click('remoteTerminal.key.ctrlC');
    await click('remoteTerminal.key.tab');
    await click('remoteTerminal.key.esc');
    await click('remoteTerminal.key.up');
    await click('remoteTerminal.key.paste');
    await click('remoteTerminal.key.clear');

    const writes = mocks.invoke.mock.calls
      .filter(([, ch, args]) => ch === DL_REMOTE_TERMINAL_CHANNEL && (args[0] as { op: string }).op === 'write')
      .map(([, , args]) => (args[0] as { data: string }).data);

    expect(writes).toEqual([
      TERMINAL_SHORTCUT_SEQUENCES.ctrlC,
      TERMINAL_SHORTCUT_SEQUENCES.tab,
      TERMINAL_SHORTCUT_SEQUENCES.esc,
      TERMINAL_SHORTCUT_SEQUENCES.up,
      'echo pasted',
      TERMINAL_SHORTCUT_SEQUENCES.clear,
    ]);

    await act(async () => {
      for (const listener of mocks.eventListeners) {
        listener('pc-1', {
          sessionId: 'term_12345678',
          generation: 'gen-1',
          event: { type: 'exit', exit: { code: 0, signal: null }, cursor: 1 },
        });
      }
    });
    expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).not.toBeNull();
    await click('remoteTerminal.restart');
    expect(
      mocks.invoke.mock.calls.some(
        ([, ch, args]) => ch === DL_REMOTE_TERMINAL_CHANNEL && (args[0] as { op: string }).op === 'restart',
      ),
    ).toBe(true);

    await act(async () => {
      root.unmount();
    });
    expect(
      mocks.invoke.mock.calls.some(
        ([, ch, args]) =>
          ch === DL_REMOTE_TERMINAL_CHANNEL &&
          (args[0] as { op: string; sessionId?: string }).op === 'close' &&
          (args[0] as { sessionId?: string }).sessionId === 'term_12345678',
      ),
    ).toBe(true);
  });

  it('flushes pending draft on Tab/arrow shortcuts and clears draft on Ctrl+C', async () => {
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId: 'term_draft_1',
          generation: 'gen-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1002,
          cwd: '/Users/dev',
          cols: 80,
          rows: 24,
          cursor: 0,
          status: 'running',
          exit: null,
          reattached: false,
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    const setInputValue = async (val: string) => {
      const input = container.querySelector('[data-testid="remoteTerminal.input"]') as HTMLInputElement;
      expect(input).not.toBeNull();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        setter?.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const click = async (testId: string) => {
      const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
      await act(async () => {
        el.click();
      });
    };

    await setInputValue('git che');
    await click('remoteTerminal.key.tab');
    await setInputValue('echo hi');
    await click('remoteTerminal.key.left');
    await setInputValue('abandoned');
    await click('remoteTerminal.key.ctrlC');

    const writes = mocks.invoke.mock.calls
      .filter(([, ch, args]) => ch === DL_REMOTE_TERMINAL_CHANNEL && (args[0] as { op: string }).op === 'write')
      .map(([, , args]) => (args[0] as { data: string }).data);
    expect(writes).toEqual([
      'git che\t',
      `echo hi${TERMINAL_SHORTCUT_SEQUENCES.left}`,
      TERMINAL_SHORTCUT_SEQUENCES.ctrlC,
    ]);
    const input = container.querySelector('[data-testid="remoteTerminal.input"]') as HTMLInputElement;
    expect(input.value).toBe('');
  });

  it('buffers live pushes during multi-page catch-up (>4 pages) without skipping replay chunks', async () => {
    let resolvePage1!: (value: unknown) => void;
    let readCall = 0;
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string; cursor?: number };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId: 'term_replay_1',
          generation: 'gen-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1003,
          cwd: '/Users/dev',
          cols: 80,
          rows: 24,
          cursor: 6,
          status: 'running',
          exit: null,
          reattached: false,
        };
      }
      if (req.op === 'read') {
        readCall += 1;
        if (readCall === 1) {
          return new Promise((resolve) => {
            resolvePage1 = resolve;
          });
        }
        return {
          version: 1,
          sessionId: 'term_replay_1',
          generation: 'gen-1',
          chunks: [{ seq: readCall, data: `[P${readCall}]` }],
          cursor: readCall,
          hasMore: readCall < 6,
          resetRequired: false,
          truncated: false,
          droppedBytes: 0,
          exit: null,
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    await act(async () => {
      for (const listener of mocks.eventListeners) {
        listener('pc-1', {
          sessionId: 'term_replay_1',
          generation: 'gen-1',
          event: { type: 'data', seq: 7, chunk: '[LIVE7]' },
        });
      }
    });

    await act(async () => {
      resolvePage1({
        version: 1,
        sessionId: 'term_replay_1',
        generation: 'gen-1',
        chunks: [{ seq: 1, data: '[P1]' }],
        cursor: 1,
        hasMore: true,
        resetRequired: false,
        truncated: false,
        droppedBytes: 0,
        exit: null,
      });
    });
    await act(async () => {});

    expect(readCall).toBe(6);
    expect(container.textContent).toContain('[P1][P2][P3][P4][P5][P6][LIVE7]');
  });

  it('closes late-resolving open session if screen unmounted while open was in flight', async () => {
    let resolveOpen!: (value: unknown) => void;
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
      if (req.op === 'open') {
        return new Promise((resolve) => {
          resolveOpen = resolve;
        });
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolveOpen({
        version: 1,
        sessionId: 'term_late_unmount',
        generation: 'gen-1',
        shellId: 'zsh',
        shellDisplayName: 'zsh',
        pid: 1004,
        cwd: '/Users/dev',
        cols: 80,
        rows: 24,
        cursor: 0,
        status: 'running',
        exit: null,
        reattached: false,
      });
    });
    await act(async () => {});

    expect(
      mocks.invoke.mock.calls.some(
        ([, ch, args]) =>
          ch === DL_REMOTE_TERMINAL_CHANNEL &&
          (args[0] as { op: string; sessionId?: string }).op === 'close' &&
          (args[0] as { sessionId?: string }).sessionId === 'term_late_unmount',
      ),
    ).toBe(true);
  });

  it('deduplicates partially overlapping coalesced push batches after replay without repeating prefix', async () => {
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId: 'term_overlap_1',
          generation: 'gen-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1005,
          cwd: '/Users/dev',
          cols: 80,
          rows: 24,
          cursor: 1,
          status: 'running',
          exit: null,
          reattached: false,
        };
      }
      if (req.op === 'read') {
        return {
          version: 1,
          sessionId: 'term_overlap_1',
          generation: 'gen-1',
          chunks: [{ seq: 1, data: 'A' }],
          cursor: 1,
          hasMore: false,
          resetRequired: false,
          truncated: false,
          droppedBytes: 0,
          exit: null,
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    await act(async () => {
      for (const listener of mocks.eventListeners) {
        listener('pc-1', {
          sessionId: 'term_overlap_1',
          generation: 'gen-1',
          event: {
            type: 'data',
            seq: 2,
            chunk: '',
            chunks: [
              { seq: 1, data: 'A' },
              { seq: 2, data: 'B' },
            ],
          },
        });
      }
    });

    const output = container.textContent ?? '';
    expect(output).toContain('AB');
    expect(output).not.toContain('AAB');
  });

  it('recovers missed exit state from successful ping reply and ignores stale pre-restart ping replies', async () => {
    vi.useFakeTimers();
    try {
      let resolveFirstPing!: (value: unknown) => void;
      let pingCalls = 0;
      mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
        const req = args[0] as { op: string };
        if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
        if (req.op === 'open' || req.op === 'restart') {
          return {
            version: 1,
            sessionId: 'term_ping_1',
            generation: req.op === 'restart' ? 'gen-2' : 'gen-1',
            shellId: 'zsh',
            shellDisplayName: 'zsh',
            pid: 1006,
            cwd: '/Users/dev',
            cols: 80,
            rows: 24,
            cursor: 0,
            status: 'running',
            exit: null,
            reattached: false,
          };
        }
        if (req.op === 'ping') {
          pingCalls += 1;
          if (pingCalls === 1) {
            return { ok: true, status: 'exited', exit: { code: 130, signal: null }, cursor: 0 };
          }
          return new Promise((resolve) => {
            resolveFirstPing = resolve;
          });
        }
        return { ok: true };
      });

      await act(async () => {
        root.render(createElement(RemoteTerminalScreen));
      });
      await act(async () => {});

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {});
      expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).not.toBeNull();

      const restartBtn = container.querySelector('[data-testid="remoteTerminal.restart"]') as HTMLButtonElement;
      await act(async () => {
        restartBtn.click();
      });
      await act(async () => {});
      expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {
        for (const listener of mocks.eventListeners) {
          listener('pc-1', {
            sessionId: 'term_ping_1',
            generation: 'gen-2',
            event: { type: 'exit', exit: { code: 0, signal: null }, cursor: 0 },
          });
        }
      });
      mocks.invoke.mockImplementationOnce(async () => ({
        version: 1,
        sessionId: 'term_ping_1',
        generation: 'gen-3',
        shellId: 'zsh',
        shellDisplayName: 'zsh',
        pid: 1007,
        cwd: '/Users/dev',
        cols: 80,
        rows: 24,
        cursor: 0,
        status: 'running',
        exit: null,
        reattached: false,
      }));
      const restartBtn2 = container.querySelector('[data-testid="remoteTerminal.restart"]') as HTMLButtonElement;
      await act(async () => {
        restartBtn2.click();
      });
      await act(async () => {});
      expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).toBeNull();

      await act(async () => {
        resolveFirstPing({ ok: true, status: 'exited', exit: { code: 1, signal: null } });
      });
      await act(async () => {});
      expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('masks no-echo secret input via explicit secure toggle and disarms after submit', async () => {
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId: 'term_secret_1',
          generation: 'gen-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1008,
          cwd: '/Users/dev',
          cols: 80,
          rows: 24,
          cursor: 0,
          status: 'running',
          exit: null,
          reattached: false,
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    const input = container.querySelector('[data-testid="remoteTerminal.input"]') as HTMLInputElement;
    const secretToggle = container.querySelector('[data-testid="remoteTerminal.key.secret"]') as HTMLButtonElement;
    const sendBtn = container.querySelector('[data-testid="remoteTerminal.send"]') as HTMLButtonElement;
    expect(input.type).toBe('text');

    await act(async () => {
      secretToggle.click();
    });
    expect(input.type).toBe('password');

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'my-sudo-pass');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      sendBtn.click();
    });

    const writes = mocks.invoke.mock.calls
      .filter(([, ch, args]) => ch === DL_REMOTE_TERMINAL_CHANNEL && (args[0] as { op: string }).op === 'write')
      .map(([, , args]) => (args[0] as { data: string }).data);
    expect(writes).toEqual(['my-sudo-pass\r']);
    expect(input.value).toBe('');
    expect(input.type).toBe('text');
  });

  it('catches up missed output when a live push has a seq gap or ping cursor advances after a silent relay blip', async () => {
    vi.useFakeTimers();
    try {
      mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
        const req = args[0] as { op: string; cursor?: number };
        if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
        if (req.op === 'open') {
          return {
            version: 1,
            sessionId: 'term_gap_1',
            generation: 'gen-1',
            shellId: 'zsh',
            shellDisplayName: 'zsh',
            pid: 1009,
            cwd: '/Users/dev',
            cols: 80,
            rows: 24,
            cursor: 0,
            status: 'running',
            exit: null,
            reattached: false,
          };
        }
        if (req.op === 'read') {
          if (req.cursor === 1) {
            return {
              version: 1,
              sessionId: 'term_gap_1',
              generation: 'gen-1',
              chunks: [
                { seq: 2, data: '[2]' },
                { seq: 3, data: '[3]' },
              ],
              cursor: 3,
              hasMore: false,
              resetRequired: false,
              truncated: false,
              droppedBytes: 0,
              exit: null,
            };
          }
          if (req.cursor === 4) {
            return {
              version: 1,
              sessionId: 'term_gap_1',
              generation: 'gen-1',
              chunks: [{ seq: 5, data: '[5]' }],
              cursor: 5,
              hasMore: false,
              resetRequired: false,
              truncated: false,
              droppedBytes: 0,
              exit: null,
            };
          }
        }
        if (req.op === 'ping') {
          return { ok: true, status: 'running', exit: null, cursor: 5 };
        }
        return { ok: true };
      });

      await act(async () => {
        root.render(createElement(RemoteTerminalScreen));
      });
      await act(async () => {});

      await act(async () => {
        for (const listener of mocks.eventListeners) {
          listener('pc-1', {
            sessionId: 'term_gap_1',
            generation: 'gen-1',
            event: { type: 'data', seq: 1, chunk: '[1]' },
          });
          listener('pc-1', {
            sessionId: 'term_gap_1',
            generation: 'gen-1',
            event: { type: 'data', seq: 4, chunk: '[4]' },
          });
        }
      });
      await act(async () => {});
      expect(container.textContent).toContain('[1][2][3][4]');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {});
      expect(container.textContent).toContain('[1][2][3][4][5]');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers when the very first frame (seq 1) is lost at cursor 0, retries after transient read failure on next heartbeat, and catches up missing tail before finalizing exit', async () => {
    vi.useFakeTimers();
    try {
      let readAttempts = 0;
      let exitPhase = false;
      mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
        const req = args[0] as { op: string; cursor?: number };
        if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
        if (req.op === 'open') {
          return {
            version: 1,
            sessionId: 'term_edge_1',
            generation: 'gen-1',
            shellId: 'zsh',
            shellDisplayName: 'zsh',
            pid: 1009,
            cwd: '/Users/dev',
            cols: 80,
            rows: 24,
            cursor: 0,
            status: 'running',
            exit: null,
            reattached: false,
          };
        }
        if (req.op === 'read') {
          readAttempts += 1;
          if (req.cursor === 0) {
            return {
              version: 1,
              sessionId: 'term_edge_1',
              generation: 'gen-1',
              chunks: [{ seq: 1, data: '[FIRST]' }],
              cursor: 1,
              hasMore: false,
              resetRequired: false,
              truncated: false,
              droppedBytes: 0,
              exit: null,
            };
          }
          if (req.cursor === 2) {
            if (readAttempts === 2) {
              throw new Error('transient relay timeout');
            }
            return {
              version: 1,
              sessionId: 'term_edge_1',
              generation: 'gen-1',
              chunks: [{ seq: 3, data: '[THREE]' }],
              cursor: 3,
              hasMore: false,
              resetRequired: false,
              truncated: false,
              droppedBytes: 0,
              exit: null,
            };
          }
          if (req.cursor === 4) {
            if (readAttempts === 4) {
              throw new Error('transient exit tail timeout');
            }
            return {
              version: 1,
              sessionId: 'term_edge_1',
              generation: 'gen-1',
              chunks: [{ seq: 5, data: '[FINAL]' }],
              cursor: 5,
              hasMore: false,
              resetRequired: false,
              truncated: false,
              droppedBytes: 0,
              exit: { code: 0, signal: null },
            };
          }
        }
        if (req.op === 'ping') {
          return exitPhase
            ? { ok: true, status: 'exited', exit: { code: 0, signal: null }, cursor: 5 }
            : { ok: true, status: 'running', exit: null, cursor: 4 };
        }
        return { ok: true };
      });

      await act(async () => {
        root.render(createElement(RemoteTerminalScreen));
      });
      await act(async () => {});

      await act(async () => {
        for (const listener of mocks.eventListeners) {
          listener('pc-1', {
            sessionId: 'term_edge_1',
            generation: 'gen-1',
            event: { type: 'data', seq: 2, chunk: '[TWO]' },
          });
        }
      });
      await act(async () => {});
      expect(container.textContent).toContain('[FIRST][TWO]');

      await act(async () => {
        for (const listener of mocks.eventListeners) {
          listener('pc-1', {
            sessionId: 'term_edge_1',
            generation: 'gen-1',
            event: { type: 'data', seq: 4, chunk: '[FOUR]' },
          });
        }
      });
      await act(async () => {});
      expect(container.textContent).not.toContain('[FOUR]');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {});
      expect(container.textContent).toContain('[FIRST][TWO][THREE][FOUR]');

      exitPhase = true;
      await act(async () => {
        for (const listener of mocks.eventListeners) {
          listener('pc-1', {
            sessionId: 'term_edge_1',
            generation: 'gen-1',
            event: { type: 'exit', exit: { code: 0, signal: null }, cursor: 5 },
          });
        }
      });
      await act(async () => {});
      expect(container.textContent).not.toContain('[FINAL]');
      expect(container.querySelector('[data-testid="remoteTerminal.restart"]')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {});
      expect(container.textContent).toContain('[FIRST][TWO][THREE][FOUR][FINAL]');
      expect(container.querySelector('[data-testid="remoteTerminal.restart"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not finalize exited on an older in-flight read when ping reports exited (both with final cursor and older-host without cursor)', async () => {
    vi.useFakeTimers();
    try {
      for (const includeCursorOnPing of [true, false]) {
        await act(async () => {
          root.unmount();
        });
        root = createRoot(container);

        let resolveOlderRead!: (value: unknown) => void;
        let readCalls = 0;
        const sid = includeCursorOnPing ? 'term_interleave_cur' : 'term_interleave_old';

        mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
          const req = args[0] as { op: string; cursor?: number };
          if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/Users/dev' };
          if (req.op === 'open') {
            return {
              version: 1,
              sessionId: sid,
              generation: 'gen-1',
              shellId: 'zsh',
              shellDisplayName: 'zsh',
              pid: 1010,
              cwd: '/Users/dev',
              cols: 80,
              rows: 24,
              cursor: 1,
              status: 'running',
              exit: null,
              reattached: false,
            };
          }
          if (req.op === 'read') {
            readCalls += 1;
            if (readCalls === 1) {
              return new Promise((resolve) => {
                resolveOlderRead = resolve;
              });
            }
            return {
              version: 1,
              sessionId: sid,
              generation: 'gen-1',
              chunks: [{ seq: 2, data: '[TAIL]' }],
              cursor: 2,
              hasMore: false,
              resetRequired: false,
              truncated: false,
              droppedBytes: 0,
              exit: { code: 0, signal: null },
            };
          }
          if (req.op === 'ping') {
            return includeCursorOnPing
              ? { ok: true, status: 'exited', exit: { code: 0, signal: null }, cursor: 2 }
              : { ok: true, status: 'exited', exit: { code: 0, signal: null } };
          }
          return { ok: true };
        });

        await act(async () => {
          root.render(createElement(RemoteTerminalScreen));
        });
        await act(async () => {});
        expect(readCalls).toBe(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });
        await act(async () => {});
        expect(container.querySelector('[data-testid="remoteTerminal.restart"]')).toBeNull();

        await act(async () => {
          resolveOlderRead({
            version: 1,
            sessionId: sid,
            generation: 'gen-1',
            chunks: [{ seq: 1, data: '[EARLY]' }],
            cursor: 1,
            hasMore: false,
            resetRequired: false,
            truncated: false,
            droppedBytes: 0,
            exit: null,
          });
        });
        await act(async () => {});

        expect(readCalls).toBe(2);
        expect(container.textContent).toContain('[EARLY][TAIL]');
        expect(container.querySelector('[data-testid="remoteTerminal.restart"]')).not.toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('expands send button hit target to >=44pt and preserves sessionId and initialCwd when retrying after a write error', async () => {
    mocks.params = { deviceId: 'pc-1', deviceName: 'Work Mac', cwd: '/workspace/task-a' };
    const openCalls: Array<{ sessionId?: string; cwd?: string }> = [];
    let failWriteOnce = true;

    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = (args[0] ?? {}) as { op?: string; sessionId?: string; cwd?: string };
      if (req.op === 'status') {
        return { version: 1, enabled: true, platform: 'darwin', activeSessions: 0, maxSessions: 4 };
      }
      if (req.op === 'open') {
        openCalls.push({ sessionId: req.sessionId, cwd: req.cwd });
        return {
          version: 1,
          sessionId: req.sessionId ?? 'term_keep_cwd',
          generation: 'gen-keep-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1009,
          cwd: req.cwd ?? '/workspace/task-a',
          cols: 80,
          rows: 24,
          cursor: 0,
          status: 'running',
          exit: null,
          reattached: Boolean(req.sessionId),
        };
      }
      if (req.op === 'write' && failWriteOnce) {
        failWriteOnce = false;
        throw new DeviceLinkError('BACKPRESSURE', 'write queue full');
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});

    const sendBtn = container.querySelector('[data-testid="remoteTerminal.send"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.getAttribute('data-hitslop')).toBe('4');

    await act(async () => {
      sendBtn!.click();
    });
    await act(async () => {});
    const retryBtn = container.querySelector('[data-testid="remoteTerminal.retry"]') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();

    await act(async () => {
      retryBtn!.click();
    });
    await act(async () => {});

    expect(openCalls).toEqual([
      { sessionId: undefined, cwd: '/workspace/task-a' },
      { sessionId: 'term_keep_cwd', cwd: '/workspace/task-a' },
    ]);
  });

  it('preserves cursorCol on CSI 2K and handles narrow-PTY wrapping with vertical CSI A/0J redraw', () => {
    const eraseBuf = new AnsiTerminalBuffer();
    eraseBuf.append('abc\x1b[2KZ');
    expect(eraseBuf.plainText()).toBe('   Z');

    const wrapBuf = new AnsiTerminalBuffer({ cols: 16 });
    wrapBuf.append('$ echo hello world');
    expect(wrapBuf.plainText()).toBe('$ echo hello wor\nld');
    wrapBuf.append('\x1b[A\x1b[3G\x1b[0JXecho hello world');
    expect(wrapBuf.plainText()).toBe('$ Xecho hello wo\nrld');

    const reflowBuf = new AnsiTerminalBuffer({ cols: 40 });
    reflowBuf.append(`${'A'.repeat(20)}${'B'.repeat(10)}`);
    reflowBuf.setCols(20);
    reflowBuf.append('\r\x1b[KX');
    expect(reflowBuf.plainText()).toBe(`${'A'.repeat(20)}\nX`);
  });

  it('handles CSI @ (ICH), CSI P (DCH), and CSI X (ECH) by display cells for shell line editing and CJK glyphs', () => {
    const bashBuf = new AnsiTerminalBuffer({ cols: 80 });
    bashBuf.append('echo ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    bashBuf.append('\r\x1b[1@X');
    expect(bashBuf.plainText()).toBe('Xecho ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    bashBuf.append('\r\x1b[1P');
    expect(bashBuf.plainText()).toBe('echo ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    bashBuf.append('\x1b[6G\x1b[3P\x1b[2@hi');
    expect(bashBuf.plainText()).toBe('echo hiDEFGHIJKLMNOPQRSTUVWXYZ');
    bashBuf.append('\x1b[2X');
    expect(bashBuf.plainText()).toBe('echo hi  FGHIJKLMNOPQRSTUVWXYZ');

    const cjkBuf = new AnsiTerminalBuffer({ cols: 10 });
    cjkBuf.append('中文AB');
    cjkBuf.append('\x1b[3G\x1b[1@X');
    expect(cjkBuf.plainText()).toBe('中X文AB');
    cjkBuf.append('\x1b[1G\x1b[2P');
    expect(cjkBuf.plainText()).toBe('X文AB');
    cjkBuf.append('\x1b[2G\x1b[1P');
    expect(cjkBuf.plainText()).toBe('X AB');

    const marginBuf = new AnsiTerminalBuffer({ cols: 6 });
    marginBuf.append('AB中文');
    marginBuf.append('\r\x1b[1@Z');
    expect(marginBuf.plainText()).toBe('ZAB中 ');

    const wrappedDchBuf = new AnsiTerminalBuffer({ cols: 8 });
    wrappedDchBuf.append('ABCDEFGHijk\r\n>');
    wrappedDchBuf.append('\x1b[2A\r\x1b[1P\x1b[2B\x1b[2G');
    wrappedDchBuf.setCols(16);
    expect(wrappedDchBuf.plainText()).toBe('BCDEFGH ijk\n>');
  });

  it('never leaks DEL on delayed local draft/IME backspace callbacks, sends consecutive DEL via explicit backspace shortcut key, and renders statusLabel with caption metadata typography', async () => {
    vi.useFakeTimers();
    try {
      const writes: string[] = [];
      mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
        const req = (args[0] ?? {}) as { op?: string; data?: string };
        if (req.op === 'status') {
          return { version: 1, enabled: true, platform: 'darwin', activeSessions: 0, maxSessions: 4 };
        }
        if (req.op === 'open') {
          return {
            version: 1,
            sessionId: 'term_bs_1',
            generation: 'gen-bs-1',
            shellId: 'bash',
            shellDisplayName: 'bash',
            pid: 1011,
            cwd: '/Users/dev',
            cols: 80,
            rows: 24,
            cursor: 0,
            status: 'running',
            exit: null,
            reattached: false,
          };
        }
        if (req.op === 'write' && typeof req.data === 'string') {
          writes.push(req.data);
        }
        return { ok: true };
      });

      await act(async () => {
        root.render(createElement(RemoteTerminalScreen));
      });
      await act(async () => {});

      const { lightColors, typeScale, lineHeight, fontWeight } = await import('@/theme/tokens');
      const statusEl = Array.from(container.querySelectorAll('span')).find((el) =>
        el.textContent?.includes('remoteTerminal.statusRunningWithShell'),
      );
      expect(statusEl).toBeTruthy();
      const statusStyle = JSON.parse(statusEl!.getAttribute('data-style') ?? '{}') as Record<string, unknown>;
      expect(statusStyle).toMatchObject({
        fontSize: typeScale.caption,
        lineHeight: lineHeight.caption,
        fontWeight: fontWeight.regular,
        color: lightColors.textTertiary,
      });

      const input = container.querySelector('[data-testid="remoteTerminal.input"]') as HTMLInputElement;
      const tabBtn = container.querySelector('[data-testid="remoteTerminal.key.tab"]') as HTMLButtonElement;
      const upBtn = container.querySelector('[data-testid="remoteTerminal.key.up"]') as HTMLButtonElement;
      const bsBtn = container.querySelector('[data-testid="remoteTerminal.key.backspace"]') as HTMLButtonElement;
      expect(bsBtn).not.toBeNull();
      const setInputValue = (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };

      await act(async () => {
        setInputValue('a');
      });
      await act(async () => {
        setInputValue('');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
      });
      expect(writes).toEqual([]);

      await act(async () => {
        setInputValue('中');
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        setInputValue('');
      });
      expect(writes).toEqual([]);

      const secretBtn = container.querySelector('[data-testid="remoteTerminal.key.secret"]') as HTMLButtonElement;
      await act(async () => {
        setInputValue('draft-only');
      });
      expect(bsBtn.disabled).toBe(true);
      await act(async () => {
        bsBtn.click();
      });
      expect(writes).toEqual([]);
      expect(input.value).toBe('draft-only');

      await act(async () => {
        secretBtn.click();
        setInputValue('s3cr3t');
      });
      expect(input.type).toBe('password');
      expect(bsBtn.disabled).toBe(true);
      await act(async () => {
        bsBtn.click();
      });
      expect(writes).toEqual([]);
      expect(input.value).toBe('s3cr3t');

      await act(async () => {
        setInputValue('');
        secretBtn.click();
      });
      expect(bsBtn.disabled).toBe(false);

      await act(async () => {
        setInputValue('git st');
      });
      await act(async () => {
        tabBtn.click();
      });
      expect(input.value).toBe('');
      await act(async () => {
        bsBtn.click();
        await vi.advanceTimersByTimeAsync(20);
        bsBtn.click();
      });
      await act(async () => {
        upBtn.click();
      });
      await act(async () => {
        bsBtn.click();
      });
      expect(writes).toEqual(['git st\t', '\x7f', '\x7f', '\x1b[A', '\x7f']);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('Android split viewport at terminal open', () => {
    type ResizeRequest = { op: string; sessionId?: string; cols?: number; rows?: number };
    const recorded = (op: string) => mocks.invoke.mock.calls
      .map(([, , args]) => args[0] as ResizeRequest).filter(req => req.op === op);
    const mount = async () => act(async () => root.render(createElement(RemoteTerminalScreen)));
    const layout = async (width: number, height: number) => act(async () => mocks.viewportLayout!({
      nativeEvent: { layout: { width, height } },
    }));
    const advance = async (ms: number) => act(async () => void await vi.advanceTimersByTimeAsync(ms));
    const open = (req: ResizeRequest) => ({
      version: 1, sessionId: 'term_split_001', generation: 'gen-split', shellId: 'sh',
      shellDisplayName: 'Mock', pid: 1, cwd: '/synthetic', cursor: 0, status: 'running',
      exit: null, reattached: Boolean(req.sessionId), cols: req.cols, rows: req.rows,
    });
    const installMock = (deferOpenNumber = 1, deferStatus = false) => {
      let opens = 0;
      let finishOpen: () => void;
      let finishStatus: () => void;
      mocks.invoke.mockImplementation((_device: string, _channel: string, [req]: [ResizeRequest]) => {
        if (req.op === 'status') {
          const status = { version: 1, enabled: true };
          if (deferStatus) return new Promise(resolve => { finishStatus = () => resolve(status); });
          return Promise.resolve(status);
        }
        if (req.op === 'open') {
          opens++;
          if (opens === deferOpenNumber) return new Promise(resolve => { finishOpen = () => resolve(open(req)); });
          return Promise.resolve(open(req));
        }
        return Promise.resolve({ ok: true });
      });
      return {
        finish: async () => act(async () => finishOpen()),
        finishStatus: async () => act(async () => finishStatus()),
      };
    };
    const tablet = () => { mocks.platform = 'android'; };
    beforeEach(() => { vi.useFakeTimers(); tablet(); });
    afterEach(() => { vi.useRealTimers(); });

    it.each([20, 240])('uses only the latest tablet viewport after a delayed open (%sms)', async elapsed => {
      const transport = installMock();
      const setCols = vi.spyOn(AnsiTerminalBuffer.prototype, 'setCols');
      try {
        await mount();
        expect(recorded('open')).toEqual([{ op: 'open', cols: 80, rows: 24 }]);
        await layout(501, 455);
        await layout(357, 287);
        await advance(elapsed);
        expect(recorded('resize')).toEqual([]);
        await transport.finish();
        await advance(250);
        expect(recorded('resize')).toEqual([{ op: 'resize', sessionId: 'term_split_001', cols: 37, rows: 13 }]);
        expect(setCols).toHaveBeenLastCalledWith(37);
        expect(recorded('write')).toEqual([]);
      } finally {
        setCols.mockRestore();
      }
    });

    it('does not resend tablet viewport geometry already requested by open', async () => {
      const transport = installMock(1, true);
      await mount();
      await layout(357, 287);
      await transport.finishStatus();
      expect(recorded('open')).toEqual([{ op: 'open', cols: 37, rows: 13 }]);
      await transport.finish();
      await advance(250);
      expect(recorded('resize')).toEqual([]);
    });

    it('does not replay old tablet geometry onto the next connection after an interleaved window change', async () => {
      const transport = installMock(2);
      await mount();
      await layout(501, 455);
      await act(async () => {
        for (const listener of mocks.disconnectListeners) listener('pc-1');
      });
      expect(recorded('open')).toEqual([
        { op: 'open', cols: 80, rows: 24 },
        { op: 'open', sessionId: 'term_split_001', cols: 53, rows: 21 },
      ]);
      await layout(357, 287);
      await advance(240);
      expect(recorded('resize')).toEqual([]);
      await transport.finish();
      await advance(240);
      expect(recorded('resize')).toEqual([{ op: 'resize', sessionId: 'term_split_001', cols: 37, rows: 13 }]);
    });

    it('does not write tablet geometry after the user leaves while open is in flight', async () => {
      const transport = installMock();
      await mount();
      await layout(357, 287);
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.back"]')!.click());
      expect(mocks.back).toHaveBeenCalled();
      await transport.finish();
      await advance(240);
      expect(recorded('resize')).toEqual([]);
    });

    it('does not change delayed-open sizing on an Android phone', async () => {
      mocks.screen = { width: 951, height: 412 };
      const transport = installMock();
      await mount();
      await layout(357, 287);
      await advance(240);
      await transport.finish();
      await advance(240);
      expect(recorded('resize')).toEqual([]);
    });
  });
});
