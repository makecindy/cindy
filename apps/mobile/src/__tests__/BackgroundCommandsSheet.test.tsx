// @vitest-environment jsdom
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { lightColors } from '@/theme/tokens';
import { BackgroundCommandsSheet } from '@/session/BackgroundCommandsSheet';
import { useSessionBackgroundCommands } from '@/session/useSessionBackgroundCommands';

const platform = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));
vi.mock('react-native', async () => {
  const React = await import('react');
  const host = (tag: string) => ({ children, testID, accessibilityLabel }: any) => React.createElement(tag, { 'data-testid': testID, 'aria-label': accessibilityLabel }, children);
  return {
    Platform: platform,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: host('div'),
    ActivityIndicator: () => React.createElement('span', { 'data-testid': 'spinner' }),
    Pressable: ({ children, testID, disabled, onPress, accessibilityLabel }: any) => (
      React.createElement('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, disabled, onClick: onPress }, children)),
    useWindowDimensions: () => ({ height: 800, width: 390 }),
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key) }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('lucide-react-native', async () => {
  const React = await import('react');
  const icon = (name: string) => () => React.createElement('i', { 'data-icon': name });
  return { ChevronDown: icon('down'), ChevronUp: icon('up'), Square: icon('square'), SquareTerminal: icon('terminal') };
});
vi.mock('@/components/AppText', async () => {
  const React = await import('react');
  return { Text: ({ children, testID }: any) => React.createElement('span', { 'data-testid': testID }, children) };
});
vi.mock('@/components/MobilePrimitives', async () => {
  const React = await import('react');
  return {
    MainWindowActionButton: ({ action }: any) => React.createElement(
      'button', { 'data-testid': action.testID, disabled: action.disabled, onClick: action.onPress }, action.label),
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    monoFont: 'mono',
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});
vi.mock('@/session/contextSheetModel', () => ({ computeContextSheetSnapHeights: () => ({ half: 400, full: 700 }) }));
vi.mock('@/session/SheetModal', async () => {
  const React = await import('react');
  return { SheetModal: ({ visible, children }: any) => (visible ? React.createElement('div', null, children) : null) };
});
vi.mock('@/session/SheetSurface', async () => {
  const React = await import('react');
  return { SheetSurface: ({ children, title }: any) => React.createElement('section', { 'aria-label': title }, children) };
});
vi.mock('@/session/SessionDetailsNative', async () => {
  const React = await import('react');
  return { SessionDetailsNative: ({ visible, children, title }: any) => (visible ? React.createElement('section', { 'aria-label': title }, children) : null) };
});

type Task = { taskId: string; taskType: string; title?: string; toolUseId?: string; provider?: string; backgroundCommandKind?: 'work' | 'service'; outputFile?: string };
const task = (taskId: string, title: string, extra: Partial<Task> = {}): Task => ({ taskId, title, taskType: 'local_bash', provider: 'claude-code', ...extra });

function computer(initial: Task[]) {
  const state = {
    tasks: [...initial], outputs: {} as Record<string, string>, offline: false, oldVersion: false, stopOldVersion: false,
    failStop: new Set<string>(), ignoreStop: new Set<string>(), stops: [] as string[],
  };
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[], _options?: { background?: boolean }) => {
    if (state.offline) throw new DeviceLinkError('NOT_CONNECTED', 'offline');
    if (state.oldVersion) throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old');
    const id = String(args[1]);
    if (channel === 'maker:session-background-tasks:list') return { tasks: state.tasks, pendingContinuations: 0 };
    if (channel === 'maker:background-task:output-tail') {
      if (!state.tasks.some(item => item.taskId === id)) return { ok: false, reason: 'not_found' };
      const text = state.outputs[id] ?? '';
      return { ok: true, text, size: text.length, ageMs: 10, truncated: false };
    }
    if (channel === 'maker:agent-task:stop') {
      if (state.stopOldVersion) throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old');
      if (state.failStop.has(id)) throw new Error('[INTERNAL] failed to stop background task');
      state.stops.push(id);
      if (!state.ignoreStop.has(id)) state.tasks = state.tasks.filter(item => item.taskId !== id);
      return { ok: true };
    }
    throw new Error(`unexpected channel ${channel}`);
  });
  return { state, invoke };
}

function Harness({ invoke, canStop = true, open = true, enabled = true, connectionEpoch = 1 }: {
  invoke: ReturnType<typeof computer>['invoke']; canStop?: boolean; open?: boolean; enabled?: boolean; connectionEpoch?: number;
}) {
  const background = useSessionBackgroundCommands({
    enabled, interactive: open, deviceId: 'computer', sessionId: 'session', invoke: invoke as never, accountGeneration: 1, connectionEpoch,
  });
  return (
    <BackgroundCommandsSheet
      visible={open} deviceId="computer" sessionId="session" invoke={invoke as never} canStop={canStop} onClose={() => {}}
      commands={background.commands} failure={background.failure} hasSnapshot={background.hasSnapshot} refresh={background.refresh}
    />
  );
}

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (testId: string) => { fireEvent.click(screen.getByTestId(testId)); await settle(); };
const byTestId = (id: string) => screen.queryByTestId(id);
const stopCalls = (invoke: ReturnType<typeof computer>['invoke']) => invoke.mock.calls.filter(call => call[1] === 'maker:agent-task:stop');

describe('background commands sheet', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    platform.OS = 'android';
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each(['android', 'ios'] as const)('lists running commands with the latest output of the opened one (%s)', async os => {
    platform.OS = os;
    const { state, invoke } = computer([task('a', 'npm run dev', { backgroundCommandKind: 'service', outputFile: '/private/tmp/a.output' }), task('b', 'pytest -x')]);
    state.outputs.b = `old line\n\u001b[32mcompiled\u001b[0m\nprogress 10%\rprogress 100%\n`;
    render(<Harness invoke={invoke} />);
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.summary').textContent).toContain('runningCount');
    expect(screen.getByTestId('session.backgroundCommands.summary').textContent).toContain('"count":2');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('npm run dev');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.service');
    expect(byTestId('session.backgroundCommands.output.a')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.stopAll')).toBeTruthy();
    expect(invoke.mock.calls.some(call => call[1] === 'maker:background-task:output-tail')).toBe(false);

    await click('session.backgroundCommands.toggle.b');
    expect(screen.getByTestId('session.backgroundCommands.output.b').textContent).toBe('old line\ncompiled\nprogress 100%');
    expect(invoke).toHaveBeenCalledWith('computer', 'maker:background-task:output-tail', ['session', 'b'], expect.not.objectContaining({ background: true }));
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('/private/tmp');

    state.outputs.b += 'next line\n';
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.output.b').textContent).toContain('next line');
    await click('session.backgroundCommands.toggle.b');
    expect(byTestId('session.backgroundCommands.output.b')).toBeNull();
  });

  it('opens a single command with its output already shown and no collapse toggle', async () => {
    const { state, invoke } = computer([task('only', 'make watch')]);
    state.outputs.only = 'ready\n';
    render(<Harness invoke={invoke} />);
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.output.only').textContent).toBe('ready');
    expect(screen.getByTestId('session.backgroundCommands.toggle.only').hasAttribute('disabled')).toBe(true);
    expect(byTestId('session.backgroundCommands.stopAll')).toBeNull();
  });

  it('stops one command, then shows it as ended only after the computer no longer lists it', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.stop.a');
    expect(stopCalls(invoke)).toHaveLength(1);
    expect(stopCalls(invoke)[0].slice(1, 3)).toEqual(['maker:agent-task:stop', ['session', 'a']]);
    expect(stopCalls(invoke)[0][3]?.background).toBeUndefined();
    expect(state.stops).toEqual(['a']);
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');
    expect(byTestId('session.backgroundCommands.stop.a')).toBeNull();
    expect(byTestId('session.backgroundCommands.stop.b')).toBeTruthy();
    expect(screen.getByTestId('session.backgroundCommands.summary').textContent).toContain('"count":1');
  });

  it('never shows a failed stop as stopped', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.failStop.add('a');
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.stop.a');
    expect(screen.getByTestId('session.backgroundCommands.notice.a').textContent).toBe('session.backgroundCommands.stopFailed');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.ended');
    expect(screen.getByTestId('session.backgroundCommands.stop.a').hasAttribute('disabled')).toBe(false);
    state.failStop.clear();
    await click('session.backgroundCommands.stop.a');
    expect(byTestId('session.backgroundCommands.notice.a')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');
  });

  it('says the stop is pending when the computer accepted it but the command is still listed', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.ignoreStop.add('a');
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.stop.a');
    expect(screen.getByTestId('session.backgroundCommands.notice.a').textContent).toBe('session.backgroundCommands.stopPending');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.ended');
  });

  it('tells the user to update an old computer that cannot stop commands', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.stopOldVersion = true;
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.stop.b');
    expect(screen.getByTestId('session.backgroundCommands.notice.b').textContent).toBe('session.backgroundCommands.stopUnsupported');
  });

  it('stops every command, and keeps the ones that failed to stop', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x'), task('c', 'tail -f log')]);
    state.failStop.add('b');
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.stopAll');
    expect(stopCalls(invoke).map(call => (call[2] as string[])[1]).sort()).toEqual(['a', 'b', 'c']);
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');
    expect(screen.getByTestId('session.backgroundCommands.row.c').textContent).toContain('session.backgroundCommands.ended');
    expect(screen.getByTestId('session.backgroundCommands.notice.b').textContent).toBe('session.backgroundCommands.stopFailed');
    expect(byTestId('session.backgroundCommands.stop.b')).toBeTruthy();
    expect(screen.getByTestId('session.backgroundCommands.summary').textContent).toContain('"count":1');
  });

  it('keeps a command that ends on its own, with the last output it produced', async () => {
    const { state, invoke } = computer([task('a', 'npm run build'), task('b', 'pytest -x')]);
    state.outputs.a = 'building\n';
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('building');
    state.tasks = state.tasks.filter(item => item.taskId !== 'a');
    await settle(5000);
    const row = screen.getByTestId('session.backgroundCommands.row.a');
    expect(row.textContent).toContain('session.backgroundCommands.ended');
    expect(byTestId('session.backgroundCommands.stop.a')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('building');
    expect(screen.getByTestId('session.backgroundCommands.summary').textContent).toContain('"count":1');
  });

  it('explains when the output of an ended command was never read and is gone', async () => {
    const { state, invoke } = computer([task('a', 'npm run build'), task('b', 'pytest -x')]);
    render(<Harness invoke={invoke} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    state.tasks = state.tasks.filter(item => item.taskId !== 'a');
    state.outputs.a = '';
    await settle(5000);
    await click('session.backgroundCommands.toggle.b');
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('session.backgroundCommands.noOutput');
  });

  it('shows shared tasks read-only without any stop control, and never sends a stop', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.outputs.a = 'hello\n';
    render(<Harness invoke={invoke} canStop={false} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('hello');
    expect(byTestId('session.backgroundCommands.stop.a')).toBeNull();
    expect(byTestId('session.backgroundCommands.stopAll')).toBeNull();
    expect(screen.getByText('session.backgroundCommands.viewOnly')).toBeTruthy();
    expect(stopCalls(invoke)).toHaveLength(0);
  });

  it('asks to update an old computer that has no background command channels', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev')]);
    state.oldVersion = true;
    render(<Harness invoke={invoke} />);
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.failure').textContent).toContain('session.backgroundCommands.failure.unsupported');
    expect(byTestId('session.backgroundCommands.retry')).toBeNull();
    await settle(60000);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('shows an offline computer with a retry that recovers the list', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.offline = true;
    render(<Harness invoke={invoke} />);
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.failure').textContent).toContain('session.backgroundCommands.failure.unreachable');
    expect(byTestId('session.backgroundCommands.row.a')).toBeNull();
    state.offline = false;
    await click('session.backgroundCommands.retry');
    expect(byTestId('session.backgroundCommands.failure')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.row.a')).toBeTruthy();
  });

  it('reads nothing while closed and forgets ended commands when reopened', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    const view = render(<Harness invoke={invoke} />);
    await settle();
    state.tasks = state.tasks.filter(item => item.taskId !== 'a');
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');
    view.rerender(<Harness invoke={invoke} open={false} />);
    await settle();
    const before = invoke.mock.calls.length;
    await settle(5000);
    expect(byTestId('session.backgroundCommands.row.a')).toBeNull();
    view.rerender(<Harness invoke={invoke} open />);
    await settle();
    expect(invoke.mock.calls.length).toBeGreaterThan(before);
    expect(byTestId('session.backgroundCommands.row.a')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.row.b')).toBeTruthy();
  });

  it('recognizes serialized [UNSUPPORTED_CAPABILITY] errors from stop as stopUnsupported', async () => {
    const { invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    const wrapped = vi.fn(async (device: string, channel: string, args: unknown[], options?: { background?: boolean }) => {
      if (channel === 'maker:agent-task:stop') {
        throw new Error('[UNSUPPORTED_CAPABILITY] stopBackgroundTask is not supported for this session');
      }
      return invoke(device, channel, args, options);
    });
    render(<Harness invoke={wrapped as never} />);
    await settle();
    await click('session.backgroundCommands.stop.a');
    expect(screen.getByTestId('session.backgroundCommands.notice.a').textContent).toBe('session.backgroundCommands.stopUnsupported');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.ended');
  });

  it('does not mark running commands ended while reconnecting on a new connectionEpoch', async () => {
    let finishReconnect!: (value: { tasks: Task[]; pendingContinuations: number }) => void;
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    let holdNextList = false;
    const wrapped = vi.fn(async (device: string, channel: string, args: unknown[], options?: { background?: boolean }) => {
      if (channel === 'maker:session-background-tasks:list' && holdNextList) {
        holdNextList = false;
        return new Promise<{ tasks: Task[]; pendingContinuations: number }>(resolve => { finishReconnect = resolve; });
      }
      return invoke(device, channel, args, options);
    });
    const view = render(<Harness invoke={wrapped as never} connectionEpoch={1} />);
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.stop.a')).toBeTruthy();

    holdNextList = true;
    view.rerender(<Harness invoke={wrapped as never} connectionEpoch={2} />);
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.ended');
    expect(screen.getByTestId('session.backgroundCommands.stop.a')).toBeTruthy();
    expect(screen.getByTestId('session.backgroundCommands.stopAll')).toBeTruthy();

    state.tasks = state.tasks.filter(item => item.taskId !== 'a');
    finishReconnect({ tasks: state.tasks, pendingContinuations: 0 });
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');
    expect(byTestId('session.backgroundCommands.stop.a')).toBeNull();
  });

  it('keeps stopPending when the post-stop refresh returns null', async () => {
    const initial = [task('a', 'npm run dev'), task('b', 'pytest -x')];
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:agent-task:stop') return { ok: true };
      return { tasks: initial, pendingContinuations: 0 };
    });
    const refresh = vi.fn<() => Promise<null>>().mockResolvedValue(null);
    const commands = [
      { taskId: 'a', title: 'npm run dev', service: false },
      { taskId: 'b', title: 'pytest -x', service: false },
    ];
    const view = render(
      <BackgroundCommandsSheet
        visible deviceId="computer" sessionId="session" invoke={invoke as never} canStop onClose={() => {}}
        commands={commands} failure={null} hasSnapshot refresh={refresh}
      />,
    );
    await click('session.backgroundCommands.stop.a');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('session.backgroundCommands.notice.a').textContent).toBe('session.backgroundCommands.stopPending');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.ended');

    view.rerender(
      <BackgroundCommandsSheet
        visible deviceId="computer" sessionId="session" invoke={invoke as never} canStop onClose={() => {}}
        commands={[commands[1]]} failure={null} hasSnapshot refresh={refresh}
      />,
    );
    expect(byTestId('session.backgroundCommands.notice.a')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');
  });

  it('updates running command metadata in place while preserving row order', async () => {
    const { state, invoke } = computer([task('a', ''), task('b', 'pytest -x')]);
    render(<Harness invoke={invoke} />);
    await settle();
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.untitled');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.service');

    state.tasks = [
      task('b', 'pytest -x'),
      task('a', 'pnpm dev --port 5173', { backgroundCommandKind: 'service', toolUseId: 'tu-1' }),
    ];
    await settle(5000);
    const rowA = screen.getByTestId('session.backgroundCommands.row.a');
    expect(rowA.textContent).toContain('pnpm dev --port 5173');
    expect(rowA.textContent).toContain('session.backgroundCommands.service');
    const rowIds = Array.from(document.querySelectorAll('[data-testid^="session.backgroundCommands.row."]'))
      .map(el => el.getAttribute('data-testid'));
    expect(rowIds).toEqual(['session.backgroundCommands.row.a', 'session.backgroundCommands.row.b']);
  });

  it('clears cached output and stops polling when the output channel is revoked while the list still succeeds', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.outputs.a = 'sensitive line\n';
    let revokeOutput = false;
    const wrapped = vi.fn(async (device: string, channel: string, args: unknown[], options?: { background?: boolean }) => {
      if (channel === 'maker:background-task:output-tail' && revokeOutput) {
        throw new DeviceLinkError('ACCESS_REVOKED', 'revoked');
      }
      return invoke(device, channel, args, options);
    });
    render(<Harness invoke={wrapped as never} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('sensitive line');

    revokeOutput = true;
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('session.backgroundCommands.outputUnavailable');
    const outputCallsAfterRevoke = wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length;

    await settle(60000);
    expect(wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length).toBe(outputCallsAfterRevoke);
    expect(screen.getByTestId('session.backgroundCommands.row.a')).toBeTruthy();

    await click('session.backgroundCommands.toggle.b');
    expect(screen.getByTestId('session.backgroundCommands.output.b').textContent).toBe('session.backgroundCommands.outputUnavailable');
    expect(wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length).toBe(outputCallsAfterRevoke);
  });

  it('stops polling the output channel when it returns CHANNEL_NOT_ALLOWED while the list still succeeds', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.outputs.a = 'old output\n';
    let refuseOutput = false;
    const wrapped = vi.fn(async (device: string, channel: string, args: unknown[], options?: { background?: boolean }) => {
      if (channel === 'maker:background-task:output-tail' && refuseOutput) {
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'not allowed');
      }
      return invoke(device, channel, args, options);
    });
    render(<Harness invoke={wrapped as never} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('old output');

    refuseOutput = true;
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('session.backgroundCommands.outputUnavailable');
    const outputCallsAfterRefusal = wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length;

    await settle(60000);
    expect(wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length).toBe(outputCallsAfterRefusal);
  });

  it('clears cached output and stops polling when the output channel returns structured forbidden', async () => {
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.outputs.a = 'secret output\n';
    let forbidOutput = false;
    const wrapped = vi.fn(async (device: string, channel: string, args: unknown[], options?: { background?: boolean }) => {
      if (channel === 'maker:background-task:output-tail' && forbidOutput) {
        return { ok: false, reason: 'forbidden' as const };
      }
      return invoke(device, channel, args, options);
    });
    render(<Harness invoke={wrapped as never} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('secret output');

    forbidOutput = true;
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('session.backgroundCommands.outputUnavailable');
    const outputCallsAfterForbidden = wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length;

    await settle(60000);
    expect(wrapped.mock.calls.filter(call => call[1] === 'maker:background-task:output-tail').length).toBe(outputCallsAfterForbidden);
  });

  it('clears ended commands and cached outputs across revocation and recovery before the new snapshot arrives', async () => {
    let resolveRecovery!: (value: { tasks: Task[]; pendingContinuations: number }) => void;
    const { state, invoke } = computer([task('a', 'npm run dev'), task('b', 'pytest -x')]);
    state.outputs.a = 'sensitive ended output\n';
    let revokeList = false;
    let holdRecovery = false;
    const wrapped = vi.fn(async (device: string, channel: string, args: unknown[], options?: { background?: boolean }) => {
      if (channel === 'maker:session-background-tasks:list') {
        if (revokeList) throw new DeviceLinkError('ACCESS_REVOKED', 'revoked');
        if (holdRecovery) {
          holdRecovery = false;
          return new Promise<{ tasks: Task[]; pendingContinuations: number }>(resolve => { resolveRecovery = resolve; });
        }
      }
      return invoke(device, channel, args, options);
    });
    const view = render(<Harness invoke={wrapped as never} />);
    await settle();
    await click('session.backgroundCommands.toggle.a');
    expect(screen.getByTestId('session.backgroundCommands.output.a').textContent).toBe('sensitive ended output');

    state.tasks = [task('b', 'pytest -x')];
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).toContain('session.backgroundCommands.ended');

    revokeList = true;
    await settle(5000);
    expect(screen.getByTestId('session.backgroundCommands.failure').textContent).toContain('session.backgroundCommands.failure.revoked');
    expect(byTestId('session.backgroundCommands.row.a')).toBeNull();
    expect(byTestId('session.backgroundCommands.output.a')).toBeNull();

    view.rerender(<Harness invoke={wrapped as never} enabled={false} />);
    await settle();
    revokeList = false;
    holdRecovery = true;
    view.rerender(<Harness invoke={wrapped as never} enabled />);
    await settle();
    expect(byTestId('session.backgroundCommands.row.a')).toBeNull();
    expect(byTestId('session.backgroundCommands.stop.a')).toBeNull();
    expect(byTestId('session.backgroundCommands.output.a')).toBeNull();
    expect(byTestId('session.backgroundCommands.row.b')).toBeNull();

    resolveRecovery({ tasks: [task('b', 'pytest -x')], pendingContinuations: 0 });
    await settle();
    expect(byTestId('session.backgroundCommands.row.a')).toBeNull();
    expect(screen.getByTestId('session.backgroundCommands.row.b')).toBeTruthy();
    expect(screen.getByTestId('session.backgroundCommands.stop.b')).toBeTruthy();
  });

  it('keeps stopPending when a stale empty post-stop refresh finishes after a newer running poll', async () => {
    let resolveStaleRefresh!: (value: { tasks: Task[]; pendingContinuations: number }) => void;
    let resolveNewerPoll!: (value: { tasks: Task[]; pendingContinuations: number }) => void;
    const runningTasks = [task('a', 'npm run dev'), task('b', 'pytest -x')];
    let listCall = 0;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'maker:agent-task:stop') return { ok: true };
      if (channel === 'maker:session-background-tasks:list') {
        listCall += 1;
        if (listCall === 1) return { tasks: runningTasks, pendingContinuations: 0 };
        if (listCall === 2) {
          return new Promise<{ tasks: Task[]; pendingContinuations: number }>(resolve => {
            resolveStaleRefresh = resolve;
          });
        }
        if (listCall === 3) {
          return new Promise<{ tasks: Task[]; pendingContinuations: number }>(resolve => {
            resolveNewerPoll = resolve;
          });
        }
        return { tasks: runningTasks, pendingContinuations: 0 };
      }
      return { ok: false, reason: 'not_found' as const };
    });
    render(<Harness invoke={invoke as never} />);
    await settle();
    expect(listCall).toBe(1);

    fireEvent.click(screen.getByTestId('session.backgroundCommands.stop.a'));
    await settle();
    expect(listCall).toBe(2);
    expect(resolveStaleRefresh).toBeTypeOf('function');

    await settle(5000);
    expect(listCall).toBe(3);
    expect(resolveNewerPoll).toBeTypeOf('function');

    resolveNewerPoll({ tasks: runningTasks, pendingContinuations: 0 });
    await settle();

    resolveStaleRefresh({ tasks: [], pendingContinuations: 0 });
    await settle();

    expect(screen.getByTestId('session.backgroundCommands.notice.a').textContent).toBe('session.backgroundCommands.stopPending');
    expect(screen.getByTestId('session.backgroundCommands.row.a').textContent).not.toContain('session.backgroundCommands.ended');
  });
});
