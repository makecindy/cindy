// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteVoiceCallRecord, RemoteVoiceCallTurn } from '@cindy/device-link';
import { MobileVoiceCallTranscriptSheet } from '../MobileVoiceCallTranscriptSheet';
import type { MobileVoiceCallSnapshot } from '../MobileVoiceCallController';
import { mobileVoiceCallStore as store } from '../mobileVoiceCallStore';

type TranscriptScrollEvent = {nativeEvent: {contentOffset: {y:number}; contentSize: {height:number}; layoutMeasurement: {height:number}; velocity?: {y:number}}};
type TranscriptScroller = {
  onTouchStart?: () => void;
  onTouchCancel?: () => void;
  onScroll?: (event: TranscriptScrollEvent) => void;
  onScrollBeginDrag?: (event: TranscriptScrollEvent) => void;
  onScrollEndDrag?: (event: TranscriptScrollEvent) => void;
  onMomentumScrollBegin?: (event: TranscriptScrollEvent) => void;
  onMomentumScrollEnd?: (event: TranscriptScrollEvent) => void;
};
const probes = vi.hoisted(() => ({
  textRenders: new Map<string, number>(),
  platform: "ios",
  scroll: null as TranscriptScroller | null,
  moves: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('react-native', async () => {
  const { createElement, useImperativeHandle } = await import('react');
  type Props = { children?: ReactNode; visible?: boolean };
  type PressableProps = Props & { accessibilityLabel?: string; onPress?: () => void };
  return {
    Platform: { get OS() { return probes.platform; }, select: (options: { ios: unknown; android?: unknown }) => probes.platform === 'android' ? options.android : options.ios },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    Modal: ({ children, visible }: Props) =>
      visible ? createElement('main', null, children) : null,
    View: ({ children }: Props) => createElement('div', null, children),
    ScrollView: ({ children, ref, ...handlers }: Props & TranscriptScroller & {ref?: React.Ref<unknown>}) => {
      useImperativeHandle(ref, () => ({scrollToEnd: probes.moves}), []);
      probes.scroll = handlers;
      return createElement('section', null, children);
    },
    Pressable: ({ children, accessibilityLabel, onPress }: PressableProps) =>
      createElement('button', { 'aria-label': accessibilityLabel, onClick: onPress }, children),
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-i18next', () => {
  const translate = (key: string) => key;
  return {
    initReactI18next: { type: '3rdParty', init: () => undefined },
    useTranslation: () => ({ t: translate }),
  };
});
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return {
    Text: ({ children }: { children?: ReactNode }) => {
      if (typeof children === 'string') {
        probes.textRenders.set(children, (probes.textRenders.get(children) ?? 0) + 1);
      }
      return createElement('span', null, children);
    },
  };
});
vi.mock('lucide-react-native', () => ({
  Hand: () => null,
  Mic: () => null,
  MicOff: () => null,
  PhoneOff: () => null,
  RefreshCw: () => null,
  SlidersHorizontal: () => null,
  X: () => null,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const styleCache = new WeakMap<
    (colors: typeof tokens.lightColors) => unknown,
    WeakMap<typeof tokens.lightColors, unknown>
  >();
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => {
      let byPalette = styleCache.get(make);
      if (!byPalette) {
        byPalette = new WeakMap();
        styleCache.set(make, byPalette);
      }
      let styles = byPalette.get(tokens.lightColors);
      if (!styles) {
        styles = make(tokens.lightColors);
        byPalette.set(tokens.lightColors, styles);
      }
      return styles;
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

function makeSnapshot(overrides: Partial<MobileVoiceCallSnapshot> = {}): MobileVoiceCallSnapshot {
  return {
    phase: 'speaking',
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

function makeTurns(count: number): RemoteVoiceCallTurn[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `turn-${index}`,
    role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
    text: `Turn ${index} body`,
    at: 1_000 + index,
  }));
}

function renderSheetWithTurns(count: number) {
  const turns = makeTurns(count);
  const callRecord: RemoteVoiceCallRecord = {
    callId: 'call-1',
    startedAt: 1_000,
    turns,
    handoffs: [],
  };
  store.setTargetAndSnapshot(callTarget, makeSnapshot({ callRecord }));
  store.openTranscript();
  const view = render(<MobileVoiceCallTranscriptSheet />);
  return {
    view,
    turns,
    callRecord,
    bodyTexts: turns.map((turn) => turn.text),
    initial: new Map(probes.textRenders),
  };
}

function renderDeltas(bodyTexts: string[], initial: Map<string, number>): number[] {
  return bodyTexts.map(
    (text) => (probes.textRenders.get(text) ?? 0) - (initial.get(text) ?? 0),
  );
}

beforeEach(() => {
  probes.textRenders.clear();
  probes.platform = "ios";
  store.reset();
});

afterEach(() => {
  cleanup();
  store.reset();
});

it('does not re-render any completed turn row when only the live draft changes', async () => {
  const { view, callRecord, bodyTexts, initial } = renderSheetWithTurns(30);
  await act(async () => {
    store.setTargetAndSnapshot(
      callTarget,
      makeSnapshot({ callRecord, transcript: 'one more word' }),
    );
  });
  expect(renderDeltas(bodyTexts, initial)).toEqual(new Array(30).fill(0));
  expect(view.getByText('one more word')).toBeTruthy();
});

it('re-renders exactly the turn whose own state changed', async () => {
  const { view, turns, callRecord, bodyTexts, initial } = renderSheetWithTurns(30);
  const flippedTurns = turns.map((turn) =>
    turn.id === 'turn-6' ? { ...turn, failed: true as const } : turn,
  );
  await act(async () => {
    store.setTargetAndSnapshot(
      callTarget,
      makeSnapshot({ callRecord: { ...callRecord, turns: flippedTurns } }),
    );
  });
  const deltas = renderDeltas(bodyTexts, initial);
  expect(deltas[6]).toBe(1);
  expect(deltas.filter((delta, index) => index !== 6 && delta !== 0)).toEqual([]);
  expect(view.getByText('message.voiceCall.sendFailed')).toBeTruthy();
});

it('renders attached handoffs and leftover handoffs with their labels', () => {
  const turns = makeTurns(2);
  const callRecord: RemoteVoiceCallRecord = {
    callId: 'call-1',
    startedAt: 1_000,
    turns,
    handoffs: [
      { id: 'handoff-1', inputId: 'turn-0', text: 'Turn 0 body', state: 'accepted' },
      { id: 'handoff-2', inputId: 'missing-turn', text: 'Orphan utterance', state: 'failed' },
    ],
  };
  store.setTargetAndSnapshot(callTarget, makeSnapshot({ callRecord }));
  store.openTranscript();
  const view = render(<MobileVoiceCallTranscriptSheet />);
  expect(view.getByText('Turn 0 body')).toBeTruthy();
  expect(view.getByText('message.voiceCall.handoff.accepted')).toBeTruthy();
  expect(view.getByText('Orphan utterance')).toBeTruthy();
  expect(view.getByText('message.voiceCall.handoff.failed')).toBeTruthy();
  expect(view.queryByText('message.voiceCall.sendFailed')).toBeNull();
});

describe("independent Android transcript viewport", () => {
  const event = (y: number, height = 1620, velocity?: number): TranscriptScrollEvent => ({
    nativeEvent: { contentOffset: { y }, contentSize: { height }, layoutMeasurement: { height: 620 }, ...(velocity == null ? {} : { velocity: { y: velocity } }) },
  });
  const drain = () => act(() => vi.advanceTimersByTime(45));
  const scroll = (name: keyof TranscriptScroller, y: number, height?: number, velocity?: number) =>
    act(() => probes.scroll?.[name]?.(event(y, height, velocity)));
  const delta = (callRecord: RemoteVoiceCallRecord, transcript: string) =>
    act(() => store.setTargetAndSnapshot(callTarget, makeSnapshot({ callRecord, transcript })));
  beforeEach(() => {
    vi.useFakeTimers();
    probes.platform = "android";
    probes.moves.mockClear();
    probes.scroll = null;
  });
  afterEach(() => vi.useRealTimers());

  it("does not pull a reader back to live text after a real drag into earlier lines", () => {
    const { callRecord, view } = renderSheetWithTurns(30);
    drain();
    expect(probes.moves).toHaveBeenCalledOnce();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScroll", 620);
    scroll("onScrollEndDrag", 600, 1620, 0);
    scroll("onMomentumScrollBegin", 600);
    scroll("onMomentumScrollEnd", 600);
    delta(callRecord, "New mock transcription");
    expect(view.getByText("New mock transcription")).toBeTruthy();
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
  });

  it("does not pull the viewport when a last-sample fling ends far from the live edge", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScroll", 997);
    scroll("onScrollEndDrag", 996, 1620, -3);
    scroll("onMomentumScrollBegin", 994);
    scroll("onMomentumScrollEnd", 610);
    delta(callRecord, "Mock fling during text update");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
  });

  it("does not let an already scheduled update take over a drag that has not produced a measurement yet", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    delta(callRecord, "Synthesized update already scheduled");
    scroll("onScrollBeginDrag", 1000);
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onTouchCancel", 1000);
    delta(callRecord, "Live after gesture cancellation");
    drain();
    expect(probes.moves).toHaveBeenCalledOnce();
  });

  it("resumes when the reader explicitly returns, not on a no-gesture reflow near the edge", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScroll", 620);
    scroll("onScrollEndDrag", 620);
    scroll("onMomentumScrollEnd", 620);
    scroll("onScroll", 998);
    scroll("onMomentumScrollBegin", 998);
    scroll("onMomentumScrollEnd", 998);
    delta(callRecord, "Do not steal scroll on relayout");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onScrollBeginDrag", 620);
    scroll("onScroll", 999);
    scroll("onScrollEndDrag", 1000);
    scroll("onMomentumScrollBegin", 1000);
    scroll("onMomentumScrollEnd", 1000);
    delta(callRecord, "Follow after manual return");
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("resumes at the live edge when a release never delivers a native momentum callback", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScroll", 620);
    scroll("onScrollEndDrag", 620, 1620, -8);
    scroll("onMomentumScrollBegin", 620);
    scroll("onMomentumScrollEnd", 620);
    scroll("onScrollBeginDrag", 620);
    scroll("onScroll", 999);
    scroll("onScrollEndDrag", 1000, 1620, 0);
    delta(callRecord, "New transcription after an unpaired release");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(140));
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
    scroll("onMomentumScrollEnd", 1000);
    drain();
    expect(probes.moves).toHaveBeenCalledOnce();
  });

  it("does not interrupt native post-touch scrolling even when its begin sample is zero", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 999, 1620, 0);
    scroll("onMomentumScrollBegin", 999, 1620, 0);
    delta(callRecord, "Native post-touch result not available yet");
    act(() => vi.advanceTimersByTime(260));
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onMomentumScrollEnd", 620);
    delta(callRecord, "Native terminal measurement is away from the edge");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
  });

  it("stays in history after an unpaired release away from the live edge", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScroll", 650);
    scroll("onScrollEndDrag", 620, 1620, 0);
    delta(callRecord, "Not enough to move the viewport");
    act(() => vi.advanceTimersByTime(220));
    scroll("onScroll", 995);
    delta(callRecord, "A synthetic reflow is not a new user gesture");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
  });

  it("waits for post-release native scroll samples to settle without any momentum callbacks", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 999, 1620, 0);
    delta(callRecord, "Wait for the last measured offset");
    act(() => vi.advanceTimersByTime(105));
    scroll("onScroll", 997);
    act(() => vi.advanceTimersByTime(35));
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onScroll", 620);
    act(() => vi.advanceTimersByTime(130));
    expect(probes.moves).not.toHaveBeenCalled();
    delta(callRecord, "The last sample settled in history");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
  });

  it("does not replay a previous release after the visible call changes", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 1000, 1620, 0);
    delta(callRecord, "Pending for prior call");
    drain();
    act(() => store.setTargetAndSnapshot(callTarget, makeSnapshot({callRecord, callId: "next-synthetic-call", transcript: "New visible call"})));
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
    act(() => vi.advanceTimersByTime(165));
    expect(probes.moves).toHaveBeenCalledOnce();
  });

  it("keeps a new gesture in charge when its predecessor never delivered a momentum callback", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 1000, 1620, 0);
    delta(callRecord, "Unconfirmed predecessor");
    drain();
    scroll("onTouchStart", 1000);
    scroll("onScrollBeginDrag", 1000);
    scroll("onScroll", 620);
    act(() => vi.advanceTimersByTime(220));
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onScrollEndDrag", 1000, 1620, 0);
    delta(callRecord, "A distinct latest return also has no callback");
    act(() => vi.advanceTimersByTime(220));
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("continues tracking the last native inertia sample even with no reported fling velocity", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 995, 1620, 0);
    scroll("onMomentumScrollEnd", 620);
    delta(callRecord, "Later after zero-velocity end-drag");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
  });

  it("lets a new touch interrupt the old native fling without leaving the transcript permanently paused", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 995);
    scroll("onMomentumScrollBegin", 995);
    delta(callRecord, "Wait during old fling");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onTouchStart", 999);
    delta(callRecord, "A new touch interrupted the old fling");
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("starts at the latest transcript when the visible sheet switches to a different task", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 440);
    scroll("onMomentumScrollEnd", 440);
    const oldEnd = probes.scroll?.onMomentumScrollEnd;
    act(() => store.setTargetAndSnapshot({ ...callTarget, sessionId: "another-synthetic-task" },
      makeSnapshot({ callRecord, transcript: "New task draft" })));
    act(() => oldEnd?.(event(440)));
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("resets to latest after the user reopens the Android transcript", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 540);
    scroll("onMomentumScrollEnd", 540);
    delta(callRecord, "Ended before hiding");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    act(() => store.closeTranscript());
    act(() => store.openTranscript());
    drain();
    expect(probes.moves).toHaveBeenCalledOnce();
  });

  it("follows one deferred visual update only on the same gesture's native terminal sample at the live edge", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 1000);
    scroll("onMomentumScrollBegin", 1000);
    delta(callRecord, "One last update during the user gesture");
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    scroll("onMomentumScrollEnd", 1000, 1644);
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
    scroll("onMomentumScrollEnd", 1000, 1644);
    drain();
    expect(probes.moves).toHaveBeenCalledOnce();
  });

  it("does not replay a superseded deferred update before the newest revision's timer", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 1000);
    scroll("onMomentumScrollBegin", 1000);
    delta(callRecord, "Previous mock update");
    drain();
    delta(callRecord, "Newest mock update");
    scroll("onMomentumScrollEnd", 1000, 1644);
    expect(probes.moves).not.toHaveBeenCalled();
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("keeps history through a null snapshot and same call id but follows a newly confirmed call on that task", () => {
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 360);
    scroll("onMomentumScrollEnd", 360);
    const setSnapshot = (next: Partial<MobileVoiceCallSnapshot>) =>
      act(() => store.setTargetAndSnapshot(callTarget, makeSnapshot({ callRecord, ...next })));
    setSnapshot({ phase: "connecting", callId: null, callRecord: null, transcript: "" });
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    setSnapshot({ phase: "listening", callId: "call-1", transcript: "Same synthetic call reconnects" });
    drain();
    expect(probes.moves).not.toHaveBeenCalled();
    setSnapshot({ phase: "listening", callId: "call-2", transcript: "Other synthetic call" });
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("does not use the Android view-held scroll gates on the existing iOS path", () => {
    probes.platform = "ios";
    const { callRecord } = renderSheetWithTurns(30);
    drain();
    probes.moves.mockClear();
    scroll("onScrollBeginDrag", 1000);
    scroll("onScrollEndDrag", 510);
    scroll("onMomentumScrollEnd", 500);
    delta(callRecord, "iOS keeps existing behavior");
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
  });

  it("follows current live transcription by default and when no reading gesture occurred", () => {
    const { callRecord, view } = renderSheetWithTurns(30);
    drain();
    expect(probes.moves).toHaveBeenCalledOnce();
    probes.moves.mockClear();
    delta(callRecord, "Default follows");
    drain();
    expect(probes.moves).toHaveBeenCalledExactlyOnceWith({ animated: true });
    expect(view.getByText("Default follows")).toBeTruthy();
  });
});
