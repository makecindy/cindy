// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { cleanup, fireEvent, render, type RenderResult } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nManager, type Insets } from 'react-native';
import { spacing } from '@/theme/tokens';
import { MobileVoiceCallBar, MobileVoiceCallPill } from '../MobileVoiceCallBar';
import type { MobileVoiceCallSnapshot } from '../MobileVoiceCallController';
import { mobileVoiceCallStore as store } from '../mobileVoiceCallStore';

const probes = vi.hoisted(() => ({ playHaptic: vi.fn(), styles: null as unknown }));

const MIN_TOUCH_TARGET = 44;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  type ViewProps = { children?: ReactNode; testID?: string; hitSlop?: number | Insets };
  type PressableProps = ViewProps & {
    style?: unknown;
    disabled?: boolean;
    onPress?: () => void;
  };
  const view = ({ children, testID, hitSlop }: ViewProps) =>
    createElement(
      'div',
      {
        'data-testid': testID,
        'data-hit-slop': hitSlop === undefined ? undefined : JSON.stringify(hitSlop),
      },
      children,
    );
  const flattenStyle = (style: unknown) =>
    Object.assign(
      {},
      ...[typeof style === 'function' ? style({ pressed: false }) : style]
        .flat(Infinity)
        .filter((item) => typeof item === 'object'),
    ) as { width?: number; height?: number };
  return {
    ActivityIndicator: () => null,
    Animated: {
      View: view,
      Value: class {
        stopAnimation() {}
      },
      loop: () => ({ start() {}, stop() {} }),
      sequence: () => ({}),
      timing: () => ({ start() {} }),
    },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Easing: { ease: () => undefined, inOut: () => () => undefined },
    I18nManager: { isRTL: false },
    Pressable: ({ children, testID, hitSlop, style, disabled, onPress }: PressableProps) => {
      const box = flattenStyle(style);
      return createElement(
        'button',
        {
          'data-testid': testID,
          'data-hit-slop': hitSlop === undefined ? undefined : JSON.stringify(hitSlop),
          'data-width': box.width,
          'data-height': box.height,
          disabled,
          onClick: onPress,
        },
        children,
      );
    },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: view,
  };
});
vi.mock('lucide-react-native', () => ({
  ArrowUp: () => null,
  ArrowUpRight: () => null,
  ChevronUp: () => null,
  CircleAlert: () => null,
  Hand: () => null,
  Maximize2: () => null,
  Mic: () => null,
  MicOff: () => null,
  Minimize2: () => null,
  PhoneOff: () => null,
  RefreshCw: () => null,
  Square: () => null,
  X: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return { Text: ({ children }: { children: ReactNode }) => createElement('span', null, children) };
});
vi.mock('@/session/sessionDurationFormat', () => ({
  formatVoiceRecordingTime: (seconds: number) => `00:${seconds}`,
}));
vi.mock('@/platform/haptics', () => ({ playHaptic: probes.playHaptic }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => {
      probes.styles = make(tokens.lightColors);
      return probes.styles;
    },
  };
});

const callTarget = {
  deviceId: 'device-1',
  deviceName: 'Desktop',
  botId: 'bot-1',
  botName: 'Cindy',
  kind: 'companion' as const,
  sessionId: 'session-1',
};

const muteButton = 'voiceCall.muteButton';
const endButton = 'voiceCall.endButton';
const collapseButton = 'voiceCall.collapseButton';
const interruptButton = 'voiceCall.interruptButton';
const stopTaskButton = 'voiceCall.stopTaskButton';

type BarProps = Partial<ComponentProps<typeof MobileVoiceCallBar>>;

function makeSnapshot(overrides: Partial<MobileVoiceCallSnapshot> = {}): MobileVoiceCallSnapshot {
  return {
    phase: 'listening',
    callId: 'call-1',
    muted: false,
    level: 0.4,
    transcript: '',
    callRecord: null,
    modelName: '',
    voice: '',
    reconnecting: null,
    speakerFiltered: false,
    exitCountdown: null,
    error: null,
    ...overrides,
  };
}

function makeHost() {
  return {
    start: vi.fn(),
    toggleMute: vi.fn(),
    interrupt: vi.fn(),
    finishUtterance: vi.fn(),
    end: vi.fn(),
    cancelExitCountdown: vi.fn(),
    retry: vi.fn(),
    refreshQuestion: vi.fn(),
  };
}

function renderBar(snapshot: Partial<MobileVoiceCallSnapshot>, props: BarProps = {}) {
  store.setTargetAndSnapshot(callTarget, makeSnapshot(snapshot));
  const host = makeHost();
  store.bindHost(host);
  const view = render(
    <MobileVoiceCallBar
      mode="floating"
      onOpenSession={() => undefined}
      onCollapse={() => undefined}
      {...props}
    />,
  );
  return { view, host };
}

async function press(view: RenderResult, testID: string): Promise<void> {
  await act(async () => {
    fireEvent.click(view.getByTestId(testID));
  });
}

function style(name: string): Record<string, number> {
  const styles = probes.styles as Record<string, Record<string, unknown>> | null;
  return (styles?.[name] ?? {}) as Record<string, number>;
}

function readHitSlop(view: RenderResult, testID: string) {
  return JSON.parse(view.getByTestId(testID).dataset.hitSlop ?? 'null') as number | Insets | null;
}

function readActionsHitSlop(view: RenderResult): Insets | null {
  const raw = view.container.querySelector('div[data-hit-slop]')?.getAttribute('data-hit-slop');
  return raw === undefined || raw === null ? null : normalizeSlop(JSON.parse(raw));
}

function normalizeSlop(slop: number | Insets | null | undefined): Insets {
  return typeof slop === 'number' ? { top: slop, right: slop, bottom: slop, left: slop } : slop ?? {};
}

type LogicalSlop = { top: number; bottom: number; start: number; end: number };

function toLogical(slop: number | Insets | null | undefined): LogicalSlop {
  const { top, bottom, left, right } = normalizeSlop(slop);
  return I18nManager.isRTL
    ? { top: top ?? 0, bottom: bottom ?? 0, start: right ?? 0, end: left ?? 0 }
    : { top: top ?? 0, bottom: bottom ?? 0, start: left ?? 0, end: right ?? 0 };
}

function measureTargets(view: RenderResult, testIDs: string[]) {
  return testIDs.map((testID) => {
    const element = view.getByTestId(testID);
    return {
      testID,
      width: Number(element.dataset.width),
      height: Number(element.dataset.height),
      slop: toLogical(readHitSlop(view, testID)),
    };
  });
}

function expectIsolatedTargets(view: RenderResult, testIDs: string[]): void {
  const row = { ...style('mainRow'), ...style('mainRowFloating') };
  const rowGap = row.gap;
  const controlGap = style('actions').gap;
  const barPadding = row.paddingHorizontal;
  let previousFrameEnd = -rowGap;
  measureTargets(view, testIDs).forEach((target, index) => {
    const next = testIDs[index + 1];
    const frameStart = previousFrameEnd + (index === 0 ? rowGap : controlGap);
    const frameEnd = frameStart + target.width;
    const { slop } = target;
    expect(
      target.height + slop.top + slop.bottom,
      `${target.testID} must be at least ${MIN_TOUCH_TARGET} pt tall`,
    ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
    expect(
      frameStart - slop.start,
      `${target.testID} must not reach into the previous control`,
    ).toBeGreaterThanOrEqual(previousFrameEnd);
    const zoneEnd = frameEnd + slop.end;
    if (next) {
      const nextStart = toLogical(readHitSlop(view, next)).start;
      expect(zoneEnd, `${target.testID} must not reach into ${next}`).toBeLessThanOrEqual(
        frameEnd + controlGap,
      );
      expect(
        slop.end + nextStart,
        `${target.testID} and ${next} must not overlap`,
      ).toBeLessThanOrEqual(controlGap);
    } else {
      expect(zoneEnd, `${target.testID} must stay inside the bar`).toBeLessThanOrEqual(
        frameEnd + barPadding,
      );
    }
    previousFrameEnd = frameEnd;
  });
}

beforeEach(() => {
  probes.playHaptic.mockReset();
  store.reset();
});

afterEach(() => {
  cleanup();
  store.reset();
  I18nManager.isRTL = false;
});

const floatingSlop = (left: number, right?: number) => ({
  top: spacing.sm,
  bottom: spacing.sm,
  left,
  right,
});

function mirror(slop: Insets): Insets {
  const { left, right, ...rest } = slop;
  return {
    ...rest,
    ...(left === undefined ? {} : { right: left }),
    ...(right === undefined ? {} : { left: right }),
  };
}

type FloatingLayout = {
  name: string;
  snapshot: Partial<MobileVoiceCallSnapshot>;
  props: BarProps;
  controls: ReadonlyArray<readonly [testID: string, slop: Insets]>;
};

const floatingLayouts: FloatingLayout[] = [
  {
    name: 'listening',
    snapshot: { phase: 'listening' },
    props: {},
    controls: [
      [muteButton, floatingSlop(spacing.sm)],
      [endButton, floatingSlop(spacing.xs)],
      [collapseButton, floatingSlop(spacing.xs, spacing.md)],
    ],
  },
  {
    name: 'speaking',
    snapshot: { phase: 'speaking' },
    props: {},
    controls: [
      [interruptButton, floatingSlop(spacing.sm)],
      [muteButton, floatingSlop(spacing.xs)],
      [endButton, floatingSlop(spacing.xs)],
      [collapseButton, floatingSlop(spacing.xs, spacing.md)],
    ],
  },
  {
    name: 'speaking with a stop-task control',
    snapshot: { phase: 'speaking' },
    props: { canStopTask: true, onStopTask: () => undefined },
    controls: [
      [stopTaskButton, floatingSlop(spacing.sm)],
      [interruptButton, floatingSlop(spacing.xs)],
      [muteButton, floatingSlop(spacing.xs)],
      [endButton, floatingSlop(spacing.xs)],
      [collapseButton, floatingSlop(spacing.xs, spacing.md)],
    ],
  },
  {
    name: 'paused',
    snapshot: { phase: 'paused' },
    props: {},
    controls: [
      [endButton, floatingSlop(spacing.sm)],
      [collapseButton, floatingSlop(spacing.xs, spacing.md)],
    ],
  },
];

it.each(floatingLayouts)('gives every floating control of the $name bar a 44 pt tall hit area that never overlaps a neighbour', ({
  snapshot,
  props,
  controls,
}) => {
  const { view } = renderBar(snapshot, props);
  expectIsolatedTargets(
    view,
    controls.map(([testID]) => testID),
  );
  for (const [testID, slop] of controls) {
    expect(readHitSlop(view, testID), testID).toEqual(slop);
  }
});

it.each(floatingLayouts)('lets the actions container of the $name bar pass every control hit area through', ({
  snapshot,
  props,
  controls,
}) => {
  const { view } = renderBar(snapshot, props);
  expect(readActionsHitSlop(view), 'the actions container must have a hit area').not.toBeNull();
  const container = toLogical(readActionsHitSlop(view));
  expect(container.start, 'the container must not reach into the status area').toBeLessThanOrEqual(
    style('mainRow').gap,
  );
  expect(container.end, 'the container must stay inside the bar').toBeLessThanOrEqual(
    style('mainRowFloating').paddingHorizontal,
  );
  for (const [testID] of controls) {
    const slop = toLogical(readHitSlop(view, testID));
    for (const edge of ['top', 'bottom', 'start', 'end'] as const) {
      expect(
        slop[edge],
        `${testID} must be reachable through the actions container (${edge})`,
      ).toBeLessThanOrEqual(container[edge]);
    }
  }
});

it('keeps the vertical hit area of the floating controls reachable inside the row in the tightest layout', () => {
  const { view } = renderBar({ phase: 'listening' });
  const row = { ...style('mainRow'), ...style('mainRowFloating') };
  const buttonHeight = style('floatingIconButton').height;
  const slop = normalizeSlop(readHitSlop(view, endButton));
  const container = toLogical(readActionsHitSlop(view));
  const slack =
    Math.max(0, row.minHeight - row.paddingTop - row.paddingBottom - buttonHeight) / 2;
  const top = Math.min(slop.top ?? 0, container.top, slack + row.paddingTop);
  const bottom = Math.min(slop.bottom ?? 0, container.bottom, slack + row.paddingBottom);
  expect(buttonHeight + top + bottom).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
});

it('mirrors the hit areas in a right-to-left layout so no control reaches into the one before it', () => {
  I18nManager.isRTL = true;
  const layout = floatingLayouts[2];
  const { view } = renderBar(layout.snapshot, layout.props);
  expectIsolatedTargets(
    view,
    layout.controls.map(([testID]) => testID),
  );
  for (const [testID, slop] of layout.controls) {
    expect(readHitSlop(view, testID), testID).toEqual(mirror(slop));
  }
  expect(readActionsHitSlop(view)).toEqual(mirror(floatingSlop(spacing.sm, spacing.md)));
});

it('lets the end control use the padding up to the bar edge when there is no collapse control', () => {
  const { view } = renderBar({ phase: 'listening' }, { onCollapse: undefined });
  expectIsolatedTargets(view, [muteButton, endButton]);
  expect(readHitSlop(view, muteButton)).toEqual(floatingSlop(spacing.sm));
  expect(readHitSlop(view, endButton)).toEqual(floatingSlop(spacing.xs, spacing.md));
});

it('leaves the hit areas of the inline bar unchanged', () => {
  const { view } = renderBar({ phase: 'speaking' }, { mode: 'inline', onCollapse: undefined });
  for (const testID of [interruptButton, muteButton, endButton]) {
    expect(readHitSlop(view, testID), testID).toBe(spacing.xs);
  }
  expect(readActionsHitSlop(view)).toBeNull();
});

type BarHapticPress = {
  name: string;
  testID: string;
  phase: MobileVoiceCallSnapshot['phase'];
  haptic: string;
  action: 'toggleMute' | 'interrupt' | 'end';
};

const barHapticPresses: BarHapticPress[] = [
  { name: 'mute', testID: muteButton, phase: 'listening', haptic: 'selection', action: 'toggleMute' },
  { name: 'interrupt', testID: interruptButton, phase: 'speaking', haptic: 'commit', action: 'interrupt' },
  { name: 'end', testID: endButton, phase: 'listening', haptic: 'commit', action: 'end' },
];

it.each(barHapticPresses)('confirms the $name press once with a $haptic haptic', async ({ testID, phase, haptic, action }) => {
  const { view, host } = renderBar({ phase });
  await press(view, testID);
  expect(host[action]).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledWith(haptic);
});

it('confirms the inline send-utterance press once with a commit haptic', async () => {
  const { view, host } = renderBar(
    { phase: 'listening', mode: 'speech', transcript: 'send this utterance' },
    { mode: 'inline' },
  );
  await press(view, 'voiceCall.finishUtteranceButton');
  expect(host.finishUtterance).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledWith('commit');
});

it('confirms the collapse press once with a selection haptic', async () => {
  const onCollapse = vi.fn();
  const { view } = renderBar({ phase: 'listening' }, { onCollapse });
  await press(view, collapseButton);
  expect(onCollapse).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledWith('selection');
});

it('plays no haptic for the stop-task control', async () => {
  const onStopTask = vi.fn();
  const { view } = renderBar({ phase: 'speaking' }, { canStopTask: true, onStopTask });
  await press(view, stopTaskButton);
  expect(onStopTask).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).not.toHaveBeenCalled();
});

it('confirms the collapsed pill expand once with a selection haptic', async () => {
  const onExpand = vi.fn();
  store.setTargetAndSnapshot(callTarget, makeSnapshot());
  const view = render(<MobileVoiceCallPill onExpand={onExpand} />);
  await press(view, 'voiceCall.collapsedPill');
  expect(onExpand).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledTimes(1);
  expect(probes.playHaptic).toHaveBeenCalledWith('selection');
});

const reconnectControls = [
  { name: 'error', snapshot: { phase: 'error', error: 'connection' } as const, testID: 'voiceCall.reconnectButton' },
  { name: 'paused', snapshot: { phase: 'paused', error: null } as const, testID: 'voiceCall.resumeButton' },
];

it.each(reconnectControls)('drops the reconnect control of the $name banner on the first press', async ({
  snapshot,
  testID,
}) => {
  const { view, host } = renderBar(snapshot);
  expect(view.getByTestId(testID)).toBeTruthy();

  await press(view, testID);

  expect(host.retry).toHaveBeenCalledTimes(1);
  expect(store.getState().snapshot.phase).toBe('connecting');
  expect(view.queryByTestId(testID)).toBeNull();
  expect(view.queryByTestId('voiceCall.dismissErrorButton')).toBeNull();
  expect(view.getByTestId(muteButton)).toBeTruthy();
  expect(view.getByTestId(endButton)).toBeTruthy();
  store.retryCall();
  expect(host.retry).toHaveBeenCalledTimes(1);
});
