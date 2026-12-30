// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteTerminalPushPayload } from '@cindy/device-link';
import { lightColors, lineHeight, spacing } from '@/theme/tokens';
import { AnsiTerminalBuffer } from '../terminalBuffer';
import RemoteTerminalScreen from '../RemoteTerminalScreen';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  eventListeners: new Set<(deviceId: string, payload: RemoteTerminalPushPayload) => void>(),
  viewportLayout: undefined as
    | ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void)
    | undefined,
}));

vi.mock('react-native', async () => {
  const React = await import('react');
  const make = (tag: string) =>
    React.forwardRef((props: Record<string, unknown>, ref) => {
      const { children, onPress, testID, accessibilityLabel } = props;
      if (tag === 'button' && testID === 'remoteTerminal.viewport') {
        mocks.viewportLayout = props.onLayout as typeof mocks.viewportLayout;
      }
      if (tag === 'button') {
        return React.createElement(
          'button',
          {
            ref,
            'data-testid': testID,
            'aria-label': accessibilityLabel,
            onClick: () => (onPress as (() => void) | undefined)?.(),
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
  useLocalSearchParams: () => ({ deviceId: 'host-1', deviceName: 'Host 1' }),
  useRouter: () => ({ back: () => {} }),
}));

vi.mock('expo-clipboard', () => ({
  getStringAsync: vi.fn(async () => ''),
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
  subscribeRemoteTerminalHostDisconnected: () => () => {},
}));

vi.mock('@/components/AppText', async () => {
  const React = await import('react');
  return {
    Text: ({
      children,
      style,
      selectable,
    }: {
      children?: React.ReactNode;
      style?: unknown;
      selectable?: boolean;
    }) =>
      React.createElement(
        'span',
        {
          'data-style': style !== undefined ? JSON.stringify(style) : undefined,
          'data-row': selectable ? '' : undefined,
        },
        children,
      ),
    TextInput: React.forwardRef(({ testID }: { testID?: string }, ref) =>
      React.createElement('input', { ref, 'data-testid': testID }),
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
  goBackGuarded: () => {},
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

const DEVICE_ID = 'host-1';
const SESSION_ID = 'term_rewrap_01';
const GENERATION = 'gen_rewrap_1';
const CHAR_WIDTH_ESTIMATE = 9;
const LINE_HEIGHT_ESTIMATE = lineHeight.bodySmall;
const RESIZE_DEBOUNCE_MS = 180;
const OPEN_COLS = 80;
const OPEN_ROWS = 24;

type TerminalRequest = { op: string; sessionId?: string; cols?: number; rows?: number };

const digits = (letter: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${letter}${index % 10}`).join('');

const ALPHA = digits('a', 30);
const BRAVO = digits('b', 50);
const ERROR_RUN = digits('e', 5);
const FOXTROT = digits('f', 20);
const PLAIN_PARAGRAPHS = [ALPHA, BRAVO, `${ERROR_RUN}${FOXTROT}`];
const OUTPUT = `${ALPHA}\n${BRAVO}\n\x1b[31m${ERROR_RUN}\x1b[0m${FOXTROT}`;

const wrappedRows = (cols: number) =>
  PLAIN_PARAGRAPHS.flatMap((paragraph) =>
    Array.from(
      { length: Math.ceil(paragraph.length / cols) },
      (_, index) => paragraph.slice(index * cols, (index + 1) * cols),
    ),
  );

describe('RemoteTerminalScreen scrollback wrapping on viewport width changes', () => {
  let container: HTMLDivElement;
  let root: Root;

  const requests = (op: string) =>
    mocks.invoke.mock.calls
      .map(([, , args]) => args[0] as TerminalRequest)
      .filter((req) => req.op === op);

  const mount = async () => {
    await act(async () => {
      root.render(createElement(RemoteTerminalScreen));
    });
    await act(async () => {});
  };

  const layout = async (cols: number, rows: number) => {
    expect(mocks.viewportLayout).toBeTypeOf('function');
    await act(async () => {
      mocks.viewportLayout!({
        nativeEvent: {
          layout: {
            width: cols * CHAR_WIDTH_ESTIMATE + spacing.md * 2,
            height: rows * LINE_HEIGHT_ESTIMATE + spacing.md * 2,
          },
        },
      });
    });
  };

  const pushOutput = (seq: number, chunk: string) =>
    act(async () => {
      for (const listener of mocks.eventListeners) {
        listener(DEVICE_ID, {
          sessionId: SESSION_ID,
          generation: GENERATION,
          event: { type: 'data', seq, chunk },
        });
      }
    });

  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  const rows = () =>
    Array.from(container.querySelectorAll('[data-row]'), (row) => row.textContent ?? '');

  const rowSpans = (index: number) => {
    const row = container.querySelectorAll('[data-row]')[index];
    return Array.from(row?.children ?? [], (span) => ({
      text: span.textContent ?? '',
      color: (JSON.parse(span.getAttribute('data-style') ?? '[]') as { color?: string }[])[1]
        ?.color,
    }));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.invoke.mockReset();
    mocks.eventListeners.clear();
    mocks.viewportLayout = undefined;
    mocks.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as TerminalRequest;
      if (req.op === 'status') return { version: 1, enabled: true };
      if (req.op === 'open') {
        return {
          version: 1,
          sessionId: SESSION_ID,
          generation: GENERATION,
          shellId: 'zsh',
          shellDisplayName: 'zsh',
          pid: 1030,
          cwd: '/work/app',
          cols: req.cols,
          rows: req.rows,
          cursor: 0,
          status: 'running',
          exit: null,
          reattached: false,
        };
      }
      return { ok: true };
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('re-wraps the existing scrollback at the new column count when the viewport width changes, without new host output', async () => {
    await mount();
    expect(requests('open')).toEqual([{ op: 'open', cols: OPEN_COLS, rows: OPEN_ROWS }]);

    await pushOutput(1, OUTPUT);
    expect(rows()).toEqual(wrappedRows(OPEN_COLS));

    await layout(40, OPEN_ROWS);

    expect(rows()).toEqual(wrappedRows(40));
    expect(rowSpans(5)).toEqual([
      { text: ERROR_RUN, color: lightColors.toolError },
      { text: FOXTROT.slice(0, 30), color: lightColors.textPrimary },
    ]);
    expect(requests('resize')).toEqual([]);
    expect(requests('read')).toEqual([]);

    await layout(160, OPEN_ROWS);
    expect(rows()).toEqual(wrappedRows(160));

    await advance(RESIZE_DEBOUNCE_MS);
    expect(requests('resize')).toEqual([
      { op: 'resize', sessionId: SESSION_ID, cols: 160, rows: OPEN_ROWS },
    ]);

    await layout(OPEN_COLS, OPEN_ROWS);
    expect(rows()).toEqual(wrappedRows(OPEN_COLS));

    await advance(RESIZE_DEBOUNCE_MS);
    expect(requests('resize')).toEqual([
      { op: 'resize', sessionId: SESSION_ID, cols: 160, rows: OPEN_ROWS },
      { op: 'resize', sessionId: SESSION_ID, cols: OPEN_COLS, rows: OPEN_ROWS },
    ]);
    expect(requests('read')).toEqual([]);
    expect(requests('open')).toHaveLength(1);
  });

  it('does not re-wrap for a layout event that leaves the column count unchanged', async () => {
    const snapshot = vi.spyOn(AnsiTerminalBuffer.prototype, 'snapshot');
    try {
      await mount();
      await pushOutput(1, OUTPUT);
      snapshot.mockClear();

      await layout(OPEN_COLS, 12);
      expect(snapshot).not.toHaveBeenCalled();
      expect(rows()).toEqual(wrappedRows(OPEN_COLS));

      await layout(OPEN_COLS, 12);
      expect(snapshot).not.toHaveBeenCalled();

      await advance(RESIZE_DEBOUNCE_MS);
      expect(requests('resize')).toEqual([
        { op: 'resize', sessionId: SESSION_ID, cols: OPEN_COLS, rows: 12 },
      ]);

      await layout(40, 12);
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(rows()).toEqual(wrappedRows(40));
    } finally {
      snapshot.mockRestore();
    }
  });
});
