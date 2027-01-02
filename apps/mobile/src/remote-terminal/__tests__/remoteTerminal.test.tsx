// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  DL_REMOTE_TERMINAL_CHANNEL,
  type RemoteTerminalPushPayload,
} from '@cindy/device-link';
import { darkColors, fontWeight, lightColors, radius, spacing } from '@/theme/tokens';
import {
  AnsiTerminalBuffer,
  TERMINAL_SHORTCUT_SEQUENCES,
  encodeCtrlKey,
} from '../terminalBuffer';
import { classifyRemoteTerminalError } from '../errorClassifier';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  confirm: vi.fn(),
  nativeDraft: null as string | null,
  clipboardText: 'echo pasted',
  params: { deviceId: 'pc-1', deviceName: 'Work Mac' } as Record<string, string>,
  eventListeners: new Set<(deviceId: string, payload: RemoteTerminalPushPayload) => void>(),
  disconnectListeners: new Set<(deviceId: string) => void>(),
  back: vi.fn(),
  rowRenders: 0,
  themeColors: null as unknown,
}));

vi.mock('react-native', async () => {
  const React = await import('react');
  const flattenStyle = (style: unknown): Record<string, unknown> => {
    const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
    const flat: Record<string, unknown> = {};
    for (const part of Array.isArray(resolved) ? resolved : [resolved]) {
      if (part && typeof part === 'object') Object.assign(flat, part);
    }
    return flat;
  };
  const serializedStyle = (style: unknown) =>
    style === undefined ? undefined : JSON.stringify(flattenStyle(style));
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
        style,
        contentContainerStyle,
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
            'data-style': serializedStyle(style),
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
        {
          ref,
          'data-testid': testID,
          'aria-label': accessibilityLabel,
          'data-style': serializedStyle(style),
          'data-content-style': serializedStyle(contentContainerStyle),
        },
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
    Text: ({
      children,
      testID,
      style,
      selectable,
    }: {
      children?: React.ReactNode;
      testID?: string;
      style?: unknown;
      selectable?: boolean;
    }) => {
      if (selectable) mocks.rowRenders += 1;
      return React.createElement(
        'span',
        {
          'data-testid': testID,
          'data-style': style !== undefined ? JSON.stringify(style) : undefined,
          'data-selectable': selectable ? '' : undefined,
        },
        children,
      );
    },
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
          onChange: (e: { target: { value: string } }) => onChangeText?.(mocks.nativeDraft ?? e.target.value),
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
    showConfirm: mocks.confirm,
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
  const sheets = new WeakMap<object, Map<unknown, unknown>>();
  mocks.themeColors = lightColors;
  return {
    useTheme: () => ({ colors: mocks.themeColors, mode: 'light' }),
    useThemedStyles: (fn: (c: typeof lightColors) => unknown) => {
      let byPalette = sheets.get(fn);
      if (!byPalette) {
        byPalette = new Map();
        sheets.set(fn, byPalette);
      }
      let sheet = byPalette.get(mocks.themeColors);
      if (!sheet) {
        sheet = fn(mocks.themeColors as typeof lightColors);
        byPalette.set(mocks.themeColors, sheet);
      }
      return sheet;
    },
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
    mocks.nativeDraft = null;
    mocks.confirm.mockReset().mockResolvedValue(false);
    mocks.clipboardText = 'echo pasted';
    mocks.eventListeners.clear();
    mocks.disconnectListeners.clear();
    mocks.params = { deviceId: 'pc-1', deviceName: 'Work Mac' };
    mocks.rowRenders = 0;
    mocks.themeColors = lightColors;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  const mountRunningSession = async (sessionId: string) => {
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/work/app' };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId,
          generation: 'gen-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1012,
          cwd: '/work/app',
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
  };

  const pushOutput = (sessionId: string, seq: number, chunk: string, generation = 'gen-1') =>
    act(async () => {
      for (const listener of mocks.eventListeners) {
        listener('pc-1', { sessionId, generation, event: { type: 'data', seq, chunk } });
      }
    });

  const rowRendersDuring = async (run: () => Promise<void>) => {
    const before = mocks.rowRenders;
    await run();
    return mocks.rowRenders - before;
  };

  const renderedRows = () => container.querySelectorAll('[data-selectable]');

  const typeDraft = (value: string) => {
    const input = container.querySelector('[data-testid="remoteTerminal.input"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    return act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const pressKey = (key: string) => act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.key.' + key + '"]')!.click();
  });

  const terminalWrites = () => mocks.invoke.mock.calls
    .filter(([, , [request]]) => request.op === 'write')
    .map(([, , [request]]) => request.data);

  it('writes a cleaned bracketed paste in one request and respects mode changes', async () => {
    await mountRunningSession('term_paste');
    await pushOutput('term_paste', 1, '\x1b[?1;20');
    await pushOutput('term_paste', 2, '04h');
    mocks.clipboardText = '\x1b[200~echo a\r\n\x1b[201~echo\tb\x03\x7f\x9b201~\n';
    await pressKey('paste');
    expect(terminalWrites()).toEqual(['\x1b[200~echo a\recho\tb\r\x1b[201~']);
    expect(mocks.confirm).not.toHaveBeenCalled();
    await pushOutput('term_paste', 3, '\x1b[?2004l');
    await pressKey('paste');
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(terminalWrites()).toHaveLength(1);
  });

  it.each(['\n', '\r', '\r\n'])('previews a trailing newline %j and keeps the draft on cancel', async (end) => {
    await mountRunningSession('term_preview');
    await typeDraft('echo ');
    mocks.clipboardText = 'a' + end;
    await pressKey('paste');
    expect(terminalWrites()).toEqual([]);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'echo a\n' }));
    mocks.confirm.mockResolvedValueOnce(true);
    await pressKey('paste');
    expect(terminalWrites()).toEqual(['echo a\r']);
  });

  const disablePaste = '\x1b[?2004l';
  it.each(Array.from({ length: disablePaste.length - 1 }, (_, i) => i + 1))(
    'confirms multiline paste after clearing at offset %i of the disable sequence',
    async (cut) => {
      await mountRunningSession('term_clear');
      await pushOutput('term_clear', 1, '\x1b[?2004h' + disablePaste.slice(0, cut));
      await pressKey('clear');
      await pushOutput('term_clear', 2, disablePaste.slice(cut));
      mocks.clipboardText = 'echo a\necho b';
      await pressKey('paste');
      expect(mocks.confirm).toHaveBeenCalledOnce();
      expect(terminalWrites()).toEqual([TERMINAL_SHORTCUT_SEQUENCES.clear]);
    },
  );

  it.each(['during', 'after'] as const)(
    'keeps live output when an old read finishes %s same-generation replay',
    async (timing) => {
      const sessionId = 'term_reattach';
      const status = { version: 1, enabled: true };
      const opened = {
        version: 1, sessionId, generation: 'gen-1', cursor: 2,
        shellId: 'zsh', shellDisplayName: 'zsh', pid: 42, cwd: '/work/app',
        cols: 80, rows: 24, status: 'running', exit: null, reattached: true,
      };
      const replay = {
        version: 1, sessionId, generation: 'gen-1', cursor: 2,
        chunks: [{ seq: 1, data: '[one]' }, { seq: 2, data: '[two]' }],
        resetRequired: false, truncated: false, hasMore: false, droppedBytes: 0, exit: null,
      };
      let finishOld!: (value: unknown) => void;
      let finishNew!: (value: unknown) => void;
      if (timing === 'during') {
        mocks.invoke.mockResolvedValueOnce(status).mockResolvedValueOnce({ ...opened, reattached: false })
          .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
        await mountRunningSession(sessionId);
      } else {
        await mountRunningSession(sessionId);
        mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
        await pushOutput(sessionId, 2, '[two]');
      }
      mocks.invoke.mockResolvedValueOnce(status).mockResolvedValueOnce(opened)
        .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
      await act(async () => {
        for (const disconnect of mocks.disconnectListeners) disconnect('pc-1');
      });
      await pushOutput(sessionId, 3, '[three]');
      expect(container.textContent).not.toContain('[three]');
      if (timing === 'during') await act(async () => finishOld(replay));
      await act(async () => finishNew(replay));
      expect(container.textContent).toContain('[one][two][three]');
      if (timing === 'after') await act(async () => finishOld(replay));
      await pushOutput(sessionId, 4, '[four]');
      expect(container.textContent).toContain('[one][two][three][four]');
    },
  );

  const replacementTerminal = (sessionId: string, cursor: number) => ({
    version: 1, sessionId, generation: 'gen-2', cursor,
    shellId: 'zsh', shellDisplayName: 'zsh', pid: 43, cwd: '/work/app',
    cols: 80, rows: 24, status: 'running', exit: null, reattached: false,
  });

  const disconnectHost = () => act(async () => {
    for (const disconnect of mocks.disconnectListeners) disconnect('pc-1');
  });

  it.each([
    ['term_probe', 1],
    ['term_other', 0],
  ] as const)('shows replacement output before a heartbeat for %s at cursor %i', async (sessionId, cursor) => {
    await mountRunningSession('term_probe');
    let finishStatus!: (value: unknown) => void;
    let finishOldRead!: (value: unknown) => void;
    mocks.invoke
      .mockImplementationOnce(() => new Promise(resolve => { finishStatus = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockResolvedValueOnce(replacementTerminal(sessionId, cursor))
      .mockResolvedValueOnce({
        version: 1, sessionId, generation: 'gen-2', cursor: 1,
        chunks: [{ seq: 1, data: '[new]' }], resetRequired: false, truncated: false,
        hasMore: false, droppedBytes: 0, exit: null,
      });
    await disconnectHost();
    await pushOutput('term_probe', 5, '[old push]');
    const reads = () => mocks.invoke.mock.calls
      .filter(([, , [request]]) => request.op === 'read')
      .map(([, , [request]]) => request.generation);
    expect(reads()).toEqual(['gen-1']);
    await act(async () => finishStatus({ version: 1, enabled: true }));
    const readsBeforeOldReply = reads();
    await act(async () => finishOldRead({
      version: 1, sessionId: 'term_probe', generation: 'gen-1', cursor: 5,
      chunks: [{ seq: 5, data: '[old read]' }], resetRequired: true, truncated: true,
      hasMore: false, droppedBytes: 10, exit: null,
    }));
    await pushOutput(sessionId, cursor + 1, '[live]', 'gen-2');
    expect(Array.from(renderedRows(), (row) => row.textContent)).toEqual([
      '— remoteTerminal.closedIdle —',
      cursor ? '[new][live]' : '[live]',
    ]);
    expect(readsBeforeOldReply).toEqual(cursor ? ['gen-1', 'gen-2'] : ['gen-1']);
    expect(mocks.invoke.mock.calls.some(([, , [request]]) => request.op === 'ping')).toBe(false);
  });

  it('preserves previous output, resets input mode, and shows idle closure notice when reconnect gets a new terminal', async () => {
    const sessionId = 'term_bg_replaced';
    await mountRunningSession(sessionId);
    await pushOutput(sessionId, 1, '$ npm run build\r\n\x1b[?2004h\x1b[31mstep 1 of 9\r\n');

    mocks.invoke
      .mockResolvedValueOnce({ version: 1, enabled: true })
      .mockResolvedValueOnce(replacementTerminal(sessionId, 1))
      .mockResolvedValueOnce({
        version: 1,
        sessionId,
        generation: 'gen-2',
        cursor: 1,
        chunks: [{ seq: 1, data: 'fresh$ ' }],
        resetRequired: false,
        truncated: false,
        hasMore: false,
        droppedBytes: 0,
        exit: null,
      });

    await disconnectHost();
    await act(async () => {});

    const text = container.textContent ?? '';
    expect(text).toContain('step 1 of 9');
    expect(text).toContain('remoteTerminal.closedIdle');
    expect(text).toContain('fresh$');

    mocks.clipboardText = 'echo one\necho two';
    await pressKey('paste');
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(terminalWrites()).toEqual([]);
  });

  it('appends idle notice and replacement output after the last row even when CSI A moved the cursor upward', async () => {
    const sessionId = 'term_bg_cursor_up';
    await mountRunningSession(sessionId);
    await pushOutput(sessionId, 1, 'line one\r\nline two\r\nline three\x1b[2A');

    mocks.invoke
      .mockResolvedValueOnce({ version: 1, enabled: true })
      .mockResolvedValueOnce(replacementTerminal(sessionId, 1))
      .mockResolvedValueOnce({
        version: 1,
        sessionId,
        generation: 'gen-2',
        cursor: 1,
        chunks: [{ seq: 1, data: 'fresh$ ' }],
        resetRequired: false,
        truncated: false,
        hasMore: false,
        droppedBytes: 0,
        exit: null,
      });

    await disconnectHost();
    await act(async () => {});

    expect(Array.from(renderedRows(), (row) => row.textContent)).toEqual([
      'line one',
      'line two',
      'line three',
      '— remoteTerminal.closedIdle —',
      'fresh$ ',
    ]);
  });

  it('keeps original output without idle notice when reattaching to the same terminal', async () => {
    const sessionId = 'term_bg_reattach';
    await mountRunningSession(sessionId);
    await pushOutput(sessionId, 1, '$ npm run build\r\nstep 1 of 9\r\n');

    mocks.invoke
      .mockResolvedValueOnce({ version: 1, enabled: true })
      .mockResolvedValueOnce({
        version: 1,
        sessionId,
        generation: 'gen-1',
        shellId: 'zsh',
        shellDisplayName: 'zsh',
        pid: 1012,
        cwd: '/work/app',
        cols: 80,
        rows: 24,
        cursor: 2,
        status: 'running',
        exit: null,
        reattached: true,
      })
      .mockResolvedValueOnce({
        version: 1,
        sessionId,
        generation: 'gen-1',
        cursor: 2,
        chunks: [{ seq: 2, data: 'step 2 of 9\r\n' }],
        resetRequired: false,
        truncated: false,
        hasMore: false,
        droppedBytes: 0,
        exit: null,
      });

    await disconnectHost();
    await act(async () => {});

    const text = container.textContent ?? '';
    expect(text).toContain('step 1 of 9');
    expect(text).toContain('step 2 of 9');
    expect(text).not.toContain('remoteTerminal.closedIdle');
  });

  it.each(['status', 'open'])('keeps reconnecting when the old terminal closes during %s', async (op) => {
    await mountRunningSession('term_probe');
    const status = { version: 1, enabled: true };
    const opened = replacementTerminal(op === 'status' ? 'term_new' : 'term_probe', 0);
    let finish!: (value: unknown) => void;
    if (op === 'open') mocks.invoke.mockResolvedValueOnce(status);
    mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    if (op === 'status') mocks.invoke.mockResolvedValueOnce(opened);
    await disconnectHost();
    expect(mocks.invoke.mock.calls.at(-1)?.[2][0].op).toBe(op);
    await act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', {
        sessionId: 'term_probe', generation: 'gen-1', event: { type: 'closed', reason: 'closed' },
      });
    });
    await act(async () => finish(op === 'status' ? status : opened));
    await pushOutput(opened.sessionId, 1, '[connected]', opened.generation);
    expect(renderedRows()[0]?.textContent).toBe('[connected]');
    expect(container.querySelector('[data-testid="remoteTerminal.disconnectedBanner"]')).toBeNull();
    expect(mocks.invoke.mock.calls.some(([, , [request]]) => request.op === 'close')).toBe(false);
  });

  it.each(['disabled', 'revoked'] as const)('stops a pending reconnect when access is %s', async (reason) => {
    await mountRunningSession('term_probe');
    let finishOpen!: (value: unknown) => void;
    mocks.invoke.mockResolvedValueOnce({ version: 1, enabled: true })
      .mockImplementationOnce(() => new Promise(resolve => { finishOpen = resolve; }));
    await disconnectHost();
    await act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', {
        sessionId: 'term_probe', generation: 'gen-1', event: { type: 'closed', reason },
      });
    });
    await act(async () => finishOpen(replacementTerminal('term_probe', 1)));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('remoteTerminal.errors.' + reason);
    expect(mocks.invoke.mock.calls.some(([, , [request]]) => request.op === 'read')).toBe(false);
  });

  it('drains the restarted terminal while a previous read is still pending', async () => {
    const sessionId = 'term_restart_replay';
    await mountRunningSession(sessionId);
    await act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', {
        sessionId, generation: 'gen-1', event: { type: 'exit', exit: { code: 0, signal: null }, cursor: 0 },
      });
    });
    let finishOld!: (value: unknown) => void;
    let finishNew!: (value: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce(replacementTerminal(sessionId, 1))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    await pushOutput(sessionId, 5, '[old]');
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.restart"]')!.click());
    await pushOutput(sessionId, 2, '[live]', 'gen-2');
    await act(async () => finishOld(null));
    await act(async () => finishNew({
      version: 1, sessionId, generation: 'gen-2', cursor: 1,
      chunks: [{ seq: 1, data: '[restart]' }], resetRequired: false, truncated: false,
      hasMore: false, droppedBytes: 0, exit: null,
    }));
    expect(renderedRows()[0]?.textContent).toBe('[restart][live]');
  });

  it('asks again after reconnecting without fresh mode information', async () => {
    await mountRunningSession('term_again');
    await pushOutput('term_again', 1, '\x1b[?2004h');
    mocks.invoke.mockResolvedValueOnce({ version: 1, enabled: true }).mockResolvedValueOnce({
      version: 1, sessionId: 'term_again', generation: 'gen-1', cursor: 1,
      shellId: 'zsh', shellDisplayName: 'zsh', pid: 42, cwd: '/work/app',
      cols: 80, rows: 24, status: 'running', exit: null, reattached: true,
    });
    await act(async () => {
      for (const disconnect of mocks.disconnectListeners) disconnect('pc-1');
    });
    mocks.clipboardText = 'echo a\n';
    await pressKey('paste');
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(terminalWrites()).toEqual([]);
    await pushOutput('term_again', 2, '\x1b[?2004h');
    await pressKey('paste');
    expect(terminalWrites()).toEqual(['\x1b[200~echo a\r\x1b[201~']);
  });

  it('forgets paste mode when replay replaces the output', async () => {
    await mountRunningSession('term_reset');
    await pushOutput('term_reset', 1, '\x1b[?2004h');
    mocks.invoke.mockResolvedValueOnce({
      version: 1, sessionId: 'term_reset', generation: 'gen-1', cursor: 3,
      chunks: [{ seq: 3, data: 'ready' }], resetRequired: true, truncated: true,
      hasMore: false, droppedBytes: 10, exit: null,
    });
    await pushOutput('term_reset', 3, 'ready');
    expect(container.textContent).toContain('ready');
    mocks.clipboardText = 'echo a\n';
    await pressKey('paste');
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(terminalWrites()).toEqual([]);
  });

  it('protects a native multiline draft on shortcuts but leaves explicit send unchanged', async () => {
    await mountRunningSession('term_native');
    mocks.nativeDraft = 'echo a\necho b';
    await typeDraft('echo a');
    await pressKey('tab');
    expect(terminalWrites()).toEqual([]);
    expect(mocks.confirm).toHaveBeenCalledOnce();
    await pushOutput('term_native', 1, '\x1b[?2004h');
    await pressKey('left');
    expect(terminalWrites()).toEqual(['\x1b[200~echo a\recho b\x1b[201~\x1b[D']);
    await typeDraft('echo a');
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.send"]')!.click());
    expect(terminalWrites().at(-1)).toBe('echo a\necho b\r');
  });

  it('masks private input in the multiline preview', async () => {
    await mountRunningSession('term_private');
    await pressKey('secret');
    mocks.clipboardText = 'echo a\n';
    await pressKey('paste');
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: '••••••\n' }));
    expect(terminalWrites()).toEqual([]);
  });

  it('drops a paste confirmed after switching computers', async () => {
    await mountRunningSession('term_switch');
    let confirm!: (value: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    mocks.clipboardText = 'echo a\n';
    await pressKey('paste');
    expect(mocks.confirm).toHaveBeenCalledOnce();
    mocks.params = { deviceId: 'pc-2' };
    await act(async () => root.render(createElement(RemoteTerminalScreen)));
    await act(async () => confirm(true));
    expect(terminalWrites()).toEqual([]);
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

  it.each(['BACKPRESSURE', 'DEVICE_OFFLINE'] as const)('keeps a restarted terminal usable when a previous write rejects with %s', async (code) => {
    const sessionId = 'term_late_write';
    await mountRunningSession(sessionId);
    let rejectWrite!: (error: Error) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="remoteTerminal.${id}"]`)!;
    await act(async () => button('send').click());
    await act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', {
        sessionId, generation: 'gen-1', event: { type: 'exit', exit: { code: 0, signal: null }, cursor: 0 },
      });
    });
    mocks.invoke.mockResolvedValueOnce({
      version: 1, sessionId, generation: 'gen-2', shellId: 'zsh', shellDisplayName: 'zsh',
      pid: 42, cwd: '/work/app', cols: 80, rows: 24, cursor: 0, status: 'running', exit: null, reattached: false,
    });
    await act(async () => button('restart').click());
    await typeDraft('new draft');
    const before = mocks.invoke.mock.calls.length;
    await act(async () => rejectWrite(new DeviceLinkError(code, 'old write failed')));
    expect(mocks.invoke.mock.calls.slice(before)).toEqual([]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[data-testid="remoteTerminal.input"]')?.value).toBe('new draft');
    expect(button('send').disabled).toBe(false);
  });

  it('keeps a new host usable when the previous host rejects a write, even if both use the same session and generation', async () => {
    await mountRunningSession('term_same_id');
    let rejectWrite!: (error: Error) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.send"]')!.click());
    mocks.params = { deviceId: 'pc-2', deviceName: 'Second computer' };
    await act(async () => root.render(createElement(RemoteTerminalScreen)));
    await typeDraft('second host draft');
    const before = mocks.invoke.mock.calls.length;
    await act(async () => rejectWrite(new DeviceLinkError('BACKPRESSURE', 'old host write failed')));
    expect(mocks.invoke.mock.calls.slice(before)).toEqual([]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[data-testid="remoteTerminal.input"]')?.value).toBe('second host draft');
  });

  it.each(['BACKPRESSURE', 'DEVICE_OFFLINE'] as const)('keeps the restart control after exit when a pending write rejects with %s', async (code) => {
    const sessionId = 'term_exited_write';
    await mountRunningSession(sessionId);
    let rejectWrite!: (error: Error) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.send"]')!.click());
    const before = mocks.invoke.mock.calls.length;
    await act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', {
        sessionId, generation: 'gen-1', event: { type: 'exit', exit: { code: 2, signal: null }, cursor: 0 },
      });
      rejectWrite(new DeviceLinkError(code, 'write failed after exit'));
    });
    expect(container.querySelector('[data-testid="remoteTerminal.restart"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.invoke.mock.calls.slice(before)).toEqual([]);
  });

  it.each(['BACKPRESSURE', 'DEVICE_OFFLINE'] as const)('preserves a rejected restart when an exited process reports a late %s write failure', async (code) => {
    const sessionId = 'term_denied_restart';
    await mountRunningSession(sessionId);
    let rejectWrite!: (error: Error) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="remoteTerminal.${id}"]`)!;
    await act(async () => button('send').click());
    await act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', {
        sessionId, generation: 'gen-1', event: { type: 'exit', exit: { code: 2, signal: null }, cursor: 0 },
      });
    });
    mocks.invoke.mockRejectedValueOnce(new DeviceLinkError('ACCESS_REVOKED', 'restart denied'));
    await act(async () => button('restart').click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('remoteTerminal.errors.revoked');
    const before = mocks.invoke.mock.calls.length;
    await act(async () => rejectWrite(new DeviceLinkError(code, 'old write failed')));
    expect(mocks.invoke.mock.calls.slice(before)).toEqual([]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('remoteTerminal.errors.revoked');
  });

  it.each(['success', 'rejection', 'second restart'] as const)('keeps the new host in control when the previous restart is pending: %s', async (outcome) => {
    const sessionId = 'term_restart_hosts';
    const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="remoteTerminal.${id}"]`);
    const exit = (host: string, generation: string) => act(async () => {
      for (const listener of mocks.eventListeners) listener(host, {
        sessionId, generation, event: { type: 'exit', exit: { code: 0, signal: null }, cursor: 0 },
      });
    });
    const reply = (generation: string) => ({
      version: 1, sessionId, generation, shellId: 'zsh', shellDisplayName: 'zsh', pid: 42,
      cwd: '/work/app', cols: 80, rows: 24, cursor: 0, status: 'running', exit: null, reattached: false,
    });
    await mountRunningSession(sessionId);
    await exit('pc-1', 'gen-1');
    let succeed!: (value: unknown) => void;
    let reject!: (reason: Error) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((resolve, fail) => { succeed = resolve; reject = fail; }));
    await act(async () => button('restart')!.click());
    mocks.params = { deviceId: 'pc-2', deviceName: 'Another computer' };
    await act(async () => root.render(createElement(RemoteTerminalScreen)));
    await typeDraft('new host draft');
    if (outcome === 'second restart') {
      await exit('pc-2', 'gen-1');
      expect(button('restart')?.disabled).toBe(false);
      let succeedNew!: (value: unknown) => void;
      mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { succeedNew = resolve; }));
      await act(async () => button('restart')!.click());
      await act(async () => reject(new DeviceLinkError('BACKPRESSURE', 'old restart failed')));
      expect(button('restart')?.disabled).toBe(true);
      await act(async () => succeedNew(reply('new-generation')));
      expect(button('send')?.disabled).toBe(false);
    } else {
      const before = mocks.invoke.mock.calls.length;
      await act(async () => {
        if (outcome === 'success') succeed(reply('retired-generation'));
        else reject(new DeviceLinkError('ACCESS_REVOKED', 'old host restart denied'));
      });
      expect(mocks.invoke.mock.calls.slice(before)).toEqual([]);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector<HTMLInputElement>('[data-testid="remoteTerminal.input"]')?.value).toBe('new host draft');
      await exit('pc-2', 'gen-1');
      expect(button('restart')?.disabled).toBe(false);
    }
  });

  it('does not submit a second restart before the busy state renders or undo a host closure when the first reply arrives', async () => {
    const sessionId = 'term_restart_closed';
    await mountRunningSession(sessionId);
    const push = (event: RemoteTerminalPushPayload['event']) => act(async () => {
      for (const listener of mocks.eventListeners) listener('pc-1', { sessionId, generation: 'gen-1', event });
    });
    await push({ type: 'exit', exit: { code: 0, signal: null }, cursor: 0 });
    let succeed!: (value: unknown) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { succeed = resolve; }));
    const button = container.querySelector<HTMLButtonElement>('[data-testid="remoteTerminal.restart"]')!;
    await act(async () => { button.click(); button.click(); });
    expect(mocks.invoke.mock.calls.filter(([, , [request]]) => request.op === 'restart')).toHaveLength(1);
    await push({ type: 'closed', reason: 'revoked' });
    const before = mocks.invoke.mock.calls.length;
    await act(async () => succeed({
      version: 1, sessionId, generation: 'retired-generation', shellId: 'zsh', shellDisplayName: 'zsh',
      pid: 42, cwd: '/work/app', cols: 80, rows: 24, cursor: 2, status: 'running', exit: null, reattached: false,
    }));
    expect(mocks.invoke.mock.calls.slice(before)).toEqual([]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('remoteTerminal.errors.revoked');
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

  it('gives all twelve shortcut keys a 44pt hit frame while the chip look and the bar layout height stay unchanged', async () => {
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { op: string };
      if (req.op === 'status') return { version: 1, enabled: true, defaultCwd: '/work/app' };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId: 'term_shortcut_keys',
          generation: 'gen-keys-1',
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1010,
          cwd: '/work/app',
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

    const readStyle = (el: Element | null, attr = 'data-style') =>
      JSON.parse(el?.getAttribute(attr) ?? 'null') as Record<string, unknown> | null;
    const barScroll = container.querySelector('[data-testid="remoteTerminal.shortcutBar"] > div');
    expect(barScroll).not.toBeNull();
    const barStyle = readStyle(barScroll, 'data-content-style');
    expect(barStyle?.flexDirection).toBe('row');
    expect(barStyle?.paddingVertical).toBe(spacing.xs);
    expect(barStyle?.gap).toBe(spacing.xs);

    const labelKeys = ['ctrl', 'secret', 'ctrlC', 'tab', 'esc', 'paste', 'clear'];
    const iconKeys = ['backspace', 'up', 'down', 'left', 'right'];
    expect(container.querySelectorAll('[data-testid^="remoteTerminal.key."]')).toHaveLength(
      labelKeys.length + iconKeys.length,
    );

    for (const id of [...labelKeys, ...iconKeys]) {
      const key = container.querySelector(`[data-testid="remoteTerminal.key.${id}"]`);
      expect(key).not.toBeNull();
      const frame = readStyle(key);
      const chip = readStyle(key!.firstElementChild);

      expect(frame?.minHeight).toBe(44);
      expect(frame?.flexDirection).toBe('column');
      expect(frame?.alignItems).toBe('center');
      expect(frame?.justifyContent).toBe('center');
      expect(key!.getAttribute('data-hitslop')).toBeNull();
      expect(frame).not.toHaveProperty('backgroundColor');
      expect(frame).not.toHaveProperty('borderWidth');
      expect(frame).not.toHaveProperty('paddingHorizontal');
      expect(frame).not.toHaveProperty('marginHorizontal');
      expect(frame).not.toHaveProperty('marginLeft');
      expect(frame).not.toHaveProperty('marginRight');

      expect(chip?.minHeight).toBe(36);
      expect(chip?.alignItems).toBe('center');
      expect(chip?.justifyContent).toBe('center');
      expect(chip?.backgroundColor).toBe(lightColors.surfaceChip);
      expect(chip?.borderColor).toBe(lightColors.border);
      expect(chip?.borderWidth).toBe(1);
      expect(chip?.borderRadius).toBe(radius.control);
      if (iconKeys.includes(id)) {
        expect(chip?.minWidth).toBe(40);
      } else {
        expect(chip?.flexDirection).toBe('row');
        expect(chip?.minWidth).toBe(44);
        expect(chip?.paddingHorizontal).toBe(spacing.sm);
      }

      expect(frame?.marginVertical).toBe(-spacing.xs);
      expect(frame?.marginVertical).toBe(-(barStyle?.paddingVertical as number));
      expect((frame?.minHeight as number) + (frame?.marginVertical as number) * 2).toBe(chip?.minHeight);
    }

    const ctrlKey = container.querySelector('[data-testid="remoteTerminal.key.ctrl"]') as HTMLButtonElement;
    await act(async () => {
      ctrlKey.click();
    });

    const armedFrame = readStyle(ctrlKey);
    const armedChip = readStyle(ctrlKey.firstElementChild);
    expect(armedFrame?.minHeight).toBe(44);
    expect(armedFrame).not.toHaveProperty('backgroundColor');
    expect(armedChip?.backgroundColor).toBe(lightColors.cta);
    expect(armedChip?.borderColor).toBe(lightColors.cta);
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

  it('re-renders only the appended rows on an output push, not the whole scrollback', async () => {
    await mountRunningSession('term_rows_1');
    const lines = Array.from({ length: 40 }, (_, index) => `line-${index}`);

    await pushOutput('term_rows_1', 1, lines.join('\n'));
    expect(renderedRows()).toHaveLength(40);
    expect(renderedRows()[39]!.textContent).toBe('line-39');

    expect(await rowRendersDuring(() => pushOutput('term_rows_1', 2, '\nline-40'))).toBe(1);
    expect(renderedRows()).toHaveLength(41);
    expect(renderedRows()[40]!.textContent).toBe('line-40');

    expect(await rowRendersDuring(() => pushOutput('term_rows_1', 3, '\nline-41\nline-42'))).toBe(2);
    expect(renderedRows()).toHaveLength(43);
    expect(container.textContent).toContain('line-42');

    expect(await rowRendersDuring(() => pushOutput('term_rows_1', 4, '\x1b[0m'))).toBe(0);
    expect(renderedRows()).toHaveLength(43);
  });

  it('re-renders a row whose line changes in place and leaves the other rows alone', async () => {
    await mountRunningSession('term_rows_2');
    await pushOutput('term_rows_2', 1, 'alpha\nbeta\ngamma');
    const spanStyle = (row: number) =>
      (
        JSON.parse(renderedRows()[row]!.firstElementChild!.getAttribute('data-style') ?? '[]') as unknown[]
      )[1];

    expect(await rowRendersDuring(() => pushOutput('term_rows_2', 2, '\r\x1b[31mX\x1b[0m'))).toBe(1);
    expect(renderedRows()).toHaveLength(3);
    expect(renderedRows()[0]!.textContent).toBe('alpha');
    expect(renderedRows()[2]!.textContent).toBe('Xamma');
    expect(spanStyle(2)).toMatchObject({ color: lightColors.toolError });

    expect(await rowRendersDuring(() => pushOutput('term_rows_2', 3, '\x1b[2A\r\x1b[1mB\x1b[0m'))).toBe(1);
    expect(renderedRows()[0]!.textContent).toBe('Blpha');
    expect(spanStyle(0)).toMatchObject({ color: lightColors.textPrimary, fontWeight: fontWeight.bold });
    expect(renderedRows()[2]!.textContent).toBe('Xamma');
  });

  it('does not re-render rows when the screen re-renders without new output', async () => {
    await mountRunningSession('term_rows_3');
    await pushOutput('term_rows_3', 1, 'one\ntwo\nthree');

    expect(await rowRendersDuring(() => typeDraft('ls -la'))).toBe(0);
    expect(renderedRows()).toHaveLength(3);
    expect(container.textContent).toContain('three');
  });

  it('re-renders every row when the theme colors change', async () => {
    await mountRunningSession('term_rows_4');
    await pushOutput('term_rows_4', 1, 'one\ntwo\nthree');
    const firstSpanColor = () =>
      (
        JSON.parse(renderedRows()[0]!.firstElementChild!.getAttribute('data-style') ?? '[]') as unknown[]
      )[1];
    expect(firstSpanColor()).toMatchObject({ color: lightColors.textPrimary });

    mocks.themeColors = darkColors;
    expect(await rowRendersDuring(() => typeDraft('theme'))).toBe(3);
    expect(firstSpanColor()).toMatchObject({ color: darkColors.textPrimary });
    expect(renderedRows()).toHaveLength(3);
  });
});
