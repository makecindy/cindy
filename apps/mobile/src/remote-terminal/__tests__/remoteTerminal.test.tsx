/**
 * 测试价值
 * - 生产入口与可观察结果：覆盖 Mobile 远程终端的 ANSI 缓冲区/截断/Ctrl 键编码、错误分类器（旧端
 *   CHANNEL_NOT_ALLOWED 降级提示升级、开关关闭提示、撤权与断网），以及 `RemoteTerminalScreen` 的真实
 *   交互链路（输出渲染、快捷键条 Ctrl+C/Tab/Esc/方向键/黏滞 Ctrl/粘贴/清屏、退出重启、卸载关闭）。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/device-link-remote-terminal.md 与
 *   docs/dev-rules/mobile-development.md（零新增原生依赖）。
 * - 现有覆盖缺口：新增手机端远程终端页面与缓冲区，无既有回归测试。
 * - 最小失败输入：旧宿主返回 CHANNEL_NOT_ALLOWED 未提示升级、快捷键未发送对应控制序列、缓冲溢出未截断。
 * - tier：unit（jsdom + 内存 mock，无原生模块或网络）。
 */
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
    Platform: { OS: 'ios', select: (obj: Record<string, unknown>) => obj.ios ?? obj.default },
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
    }: {
      title: string;
      action?: { label: string; onPress: () => void; testID?: string };
    }) =>
      React.createElement(
        'div',
        { 'data-testid': 'header' },
        title,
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
    // Split CSI across chunk boundary
    buf.append('\x1b[3');
    buf.append('1mERR\x1b[0m');
    const snap = buf.snapshot();
    expect(snap.lines[0]?.spans).toMatchObject([{ text: 'OK', tone: 'green' }]);
    expect(snap.lines[1]?.spans.map((s) => s.text).join('')).toBe('progress 100%');
    expect(snap.lines[2]?.spans).toMatchObject([{ text: 'ERR', tone: 'red' }]);

    // Bounded ring drops older lines
    for (let i = 0; i < 40; i += 1) buf.append(`\nline-${i}`);
    const bounded = buf.snapshot();
    expect(bounded.lines.length).toBeLessThanOrEqual(20);
    expect(bounded.truncated).toBe(true);
    expect(bounded.droppedLines).toBeGreaterThan(0);

    // CSI 2J clears buffer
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

    // Huge CSI C cursor jump must not allocate unbounded spaces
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
    mocks.eventListeners.clear();
    mocks.disconnectListeners.clear();
    mocks.params = { deviceId: 'pc-1', deviceName: 'Work Mac' };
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

    // Push live terminal output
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

    // Trigger Ctrl+C, Tab, Esc, Up arrow, Paste, Clear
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

    // Exit event shows restart banner, clicking Restart sends restart op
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

    // Unmount sends close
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
        // Serve 6 total pages (>4) so we prove pagination does not stop at 4 rounds.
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

    // Live push seq=7 arrives BEFORE page 1 of replay resolves.
    await act(async () => {
      for (const listener of mocks.eventListeners) {
        listener('pc-1', {
          sessionId: 'term_replay_1',
          generation: 'gen-1',
          event: { type: 'data', seq: 7, chunk: '[LIVE7]' },
        });
      }
    });

    // Now resolve page 1 and let pages 2..6 drain + live push apply in order.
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

    // Unmount BEFORE open resolves.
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

    // Coalesced push carries seq 1 ("A") + seq 2 ("B"); seq 1 was already replayed so output must be "AB", not "AAB".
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

      // Advance one heartbeat interval: ping succeeds with status='exited' -> restores exited banner & Restart button.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {});
      expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).not.toBeNull();

      // Click Restart -> moves to generation 'gen-2' (running).
      const restartBtn = container.querySelector('[data-testid="remoteTerminal.restart"]') as HTMLButtonElement;
      await act(async () => {
        restartBtn.click();
      });
      await act(async () => {});
      expect(container.querySelector('[data-testid="remoteTerminal.exitedBanner"]')).toBeNull();

      // Trigger a second ping on gen-2, then simulate an exit + another restart to gen-3, or simply verify
      // delayed stale ping resolution after sessionId/generation changes does NOT flip the new running session back to exited.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      // Push exit + restart to bump generation before the in-flight ping resolves.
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

      // Stale gen-2 ping finally resolves as exited -> MUST be ignored for gen-3.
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

      // Live push seq 1 arrives normally, then seq 4 arrives (gap 2..3 dropped during brief relay blip).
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

      // Subsequent silent drop (seq 5 never pushed): ping returns cursor=5 -> triggers read catch-up for [5].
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
          // 1) First-frame loss recovery at cursor 0 -> returns seq 1.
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
          // 2) Gap after seq 2: first read fails transiently, heartbeat retry succeeds with seq 3.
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
          // 3) Pre-exit final frame (seq 5) lost before exit push: first read fails, heartbeat retry catches up and delivers exit.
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

      // Case 1: Frame #1 lost while contiguousSeq === 0; frame #2 arrives first.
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

      // Case 2: Frame #3 lost, frame #4 arrives; initial read(cursor=2) fails transiently.
      // Buffered [FOUR] must NOT be applied ahead of the gap so cursor stays at 2.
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

      // Next heartbeat retries read(cursor=2) -> recovers [THREE] and drains buffered [FOUR].
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await act(async () => {});
      expect(container.textContent).toContain('[FIRST][TWO][THREE][FOUR]');

      // Case 3: Final frame #5 lost before exit push (cursor=5); initial tail read(cursor=4) fails transiently.
      // Screen must stay in running phase (no restart button yet) until heartbeat catches up seq 5!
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

      // Next heartbeat retries read(cursor=4) -> renders [FINAL] and only now transitions to exited.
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
              // Older in-flight read that will resolve with cursor=1, hasMore=false, exit=null AFTER ping already reported exited.
              return new Promise((resolve) => {
                resolveOlderRead = resolve;
              });
            }
            // Follow-up post-exit tail read from cursor=1 returns the final output [TAIL] at seq 2.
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

        // Heartbeat arrives WHILE older read(cursor=0) is still in flight and reports status='exited'.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });
        await act(async () => {});
        expect(container.querySelector('[data-testid="remoteTerminal.restart"]')).toBeNull();

        // Older read resolves with cursor=1, hasMore=false, exit=null:
        // must NOT finalize exited yet; must automatically issue follow-up read(cursor=1) for [TAIL]!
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

    // Primary send button is 40x40 visible with hitSlop=4 (48x48pt >= 44x44pt).
    const sendBtn = container.querySelector('[data-testid="remoteTerminal.send"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.getAttribute('data-hitslop')).toBe('4');

    // Trigger write failure -> enters error state while sessionIdRef still points to term_keep_cwd.
    await act(async () => {
      sendBtn!.click();
    });
    await act(async () => {});
    const retryBtn = container.querySelector('[data-testid="remoteTerminal.retry"]') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();

    // Retrying from error state reattaches existing sessionId AND keeps initialCwd for fallback recreation.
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

    // 16-col narrow PTY: `$ echo hello world` wraps across 2 display rows;
    // Bash moves up via CSI A to row 0 col 2 and redraws after inserting `X`.
    const wrapBuf = new AnsiTerminalBuffer({ cols: 16 });
    wrapBuf.append('$ echo hello world');
    expect(wrapBuf.plainText()).toBe('$ echo hello wor\nld');
    wrapBuf.append('\x1b[A\x1b[3G\x1b[0JXecho hello world');
    expect(wrapBuf.plainText()).toBe('$ Xecho hello wo\nrld');

    // Narrowing viewport from 40 -> 20 reflows soft-wrapped rows & cursor so `\r\x1b[KX` only erases row 1.
    const reflowBuf = new AnsiTerminalBuffer({ cols: 40 });
    reflowBuf.append(`${'A'.repeat(20)}${'B'.repeat(10)}`);
    reflowBuf.setCols(20);
    reflowBuf.append('\r\x1b[KX');
    expect(reflowBuf.plainText()).toBe(`${'A'.repeat(20)}\nX`);
  });

  /** 测试价值
   * - 生产入口与可观察结果：`AnsiTerminalBuffer` 处理 Bash/readline 行编辑的 `CSI @` (ICH)、`CSI P` (DCH)
   *   与 `CSI X` (ECH)，包括 80 列普通命令在行首/行中插入删除、宽 CJK 2 列单元格边界及行右边界裁剪，
   *   保证手机终端显示文字与真实 shell 执行的命令一致。
   * - Bug 依据：PR #15381 评审（#6185829917 / #discussion_r4797315543）。
   * - 现有覆盖缺口：此前 `handleCsi` 未实现 `@`/`P`/`X`，插入被覆盖、删除完全无效。
   * - 最小失败输入：80 列输出 `echo ABCDEFGHIJKLMNOPQRSTUVWXYZ` 后 `\r\x1b[1@X` 与 `\r\x1b[1P`。
   * - tier：unit，真实 `AnsiTerminalBuffer`。
   */
  it('handles CSI @ (ICH), CSI P (DCH), and CSI X (ECH) by display cells for shell line editing and CJK glyphs', () => {
    // 1) Exact Bash 80-col readline sequence: Ctrl+A -> insert 'X' -> delete 'X' -> insert inside args
    const bashBuf = new AnsiTerminalBuffer({ cols: 80 });
    bashBuf.append('echo ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    // Ctrl+A moves to col 0; typing 'X' emits CSI 1@ + 'X'
    bashBuf.append('\r\x1b[1@X');
    expect(bashBuf.plainText()).toBe('Xecho ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    // Deleting the leading 'X' emits CSI 1P
    bashBuf.append('\r\x1b[1P');
    expect(bashBuf.plainText()).toBe('echo ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    // Move right to 'A' (col 5), delete 3 chars ('ABC'), insert 2 chars ('hi')
    bashBuf.append('\x1b[6G\x1b[3P\x1b[2@hi');
    expect(bashBuf.plainText()).toBe('echo hiDEFGHIJKLMNOPQRSTUVWXYZ');
    // CSI 2X erases 'DE' to spaces in place without shifting 'FG...'
    bashBuf.append('\x1b[2X');
    expect(bashBuf.plainText()).toBe('echo hi  FGHIJKLMNOPQRSTUVWXYZ');

    // 2) Wide CJK 2-column cell integrity on ICH and DCH
    const cjkBuf = new AnsiTerminalBuffer({ cols: 10 });
    cjkBuf.append('中文AB');
    // Move to col 2 ('文'), insert 1 col + 'X' -> '中X文AB'
    cjkBuf.append('\x1b[3G\x1b[1@X');
    expect(cjkBuf.plainText()).toBe('中X文AB');
    // Move to col 0 ('中'), delete 2 display cols -> 'X文AB'
    cjkBuf.append('\x1b[1G\x1b[2P');
    expect(cjkBuf.plainText()).toBe('X文AB');
    // Splitting a wide cell ('文' occupies cols 1..2) with CSI 1P at col 1 clears orphan continuation cleanly
    cjkBuf.append('\x1b[2G\x1b[1P');
    expect(cjkBuf.plainText()).toBe('X AB');

    // 3) ICH clamps overflow past cols right margin without leaving dangling wide continuation
    const marginBuf = new AnsiTerminalBuffer({ cols: 6 });
    marginBuf.append('AB中文');
    marginBuf.append('\r\x1b[1@Z');
    // Shifted right by 1: Z A B 中(cols 3..4) and '文' starts at col 5 -> col 6 overflows, so col 5 clears to ' '
    expect(marginBuf.plainText()).toBe('ZAB中 ');

    // 4) Soft-wrap -> DCH -> resize reflow preserves vacated trailing blank cell like xterm
    const wrappedDchBuf = new AnsiTerminalBuffer({ cols: 8 });
    wrappedDchBuf.append('ABCDEFGHijk\r\n>');
    // Move to row 0 col 0, delete 1 char ('A'), move back to row 2 col 1, then widen to 16 cols
    wrappedDchBuf.append('\x1b[2A\r\x1b[1P\x1b[2B\x1b[2G');
    wrappedDchBuf.setCols(16);
    expect(wrappedDchBuf.plainText()).toBe('BCDEFGH ijk\n>');
  });

  /** 测试价值
   * - 生产入口与可观察结果：`RemoteTerminalScreen` 不再基于时间窗猜 `onKeyPress`/`onChangeText` 配对：
   *   1) 仅删除本地草稿或 IME 组字时，无论 Android（`onChangeText('')` 后延迟 >80ms 才到达 `onKeyPress('Backspace')`）
   *      还是 iOS（`onKeyPress('Backspace')` 后延迟 >50ms 才到达 `onChangeText('')`），均绝不向 PTY 泄漏 DEL；
   *   2) 按 Tab 补全或 ↑ 调出历史清空草稿后，通过快捷键条显式 `⌫`（DEL）键可连续可靠发送 `\x7f`；
   *   3) 状态栏 `statusLabel` 使用短状态元数据排版（`caption` 12/18 regular `textTertiary`）。
   * - Bug 依据：PR #15381 评审（#6186247735 第 1 项 / #discussion_r4797315550 / #discussion_r4797315535）。
   * - 现有覆盖缺口：此前用 50/80ms 时间窗推断回调配对，在 81ms Android 延迟或 51ms iOS 延迟下会误删或吞键。
   * - 最小失败输入：延迟 100ms 触发本地草稿删除回调配对并断言零 DEL 泄漏，随后连按两次显式 `remoteTerminal.key.backspace` 断言发送两次 `\x7f`。
   * - tier：unit，真实 `RemoteTerminalScreen` 组件交互。
   */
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

      // Verify statusLabel typography matches Mobile design guide §3 short status metadata (caption 12/18 regular textTertiary).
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

      // 1) Android delayed-callback regression: deleting local draft 'a' fires onChangeText('') first,
      //    and onKeyPress('Backspace') arrives 100ms (>80ms) later -> ZERO DEL leaked to PTY!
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

      // 2) iOS delayed-callback regression: deleting local draft/IME '中' fires onKeyPress('Backspace') first,
      //    onChangeText('') arrives 100ms (>50ms) later -> ZERO DEL leaked; tapping explicit DEL twice within 40ms sends both!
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

      // 2B) Non-empty local draft ('draft-only') AND masked secret draft ('s3cr3t'):
      //     explicit DEL shortcut key is disabled and sends ZERO bytes to host, leaving draft untouched!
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

      // Clear local draft & exit secret mode before testing Tab/Up empty-draft DEL path
      await act(async () => {
        setInputValue('');
        secretBtn.click();
      });
      expect(bsBtn.disabled).toBe(false);

      // 3) Tab completion + Up history clear draft; explicit DEL shortcut key sends consecutive DEL reliably (even 20ms apart).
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
});
