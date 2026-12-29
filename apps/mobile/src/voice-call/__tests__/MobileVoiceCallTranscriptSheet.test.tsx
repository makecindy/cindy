// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteVoiceCallRecord, RemoteVoiceCallTurn } from '@cindy/device-link';
import { MobileVoiceCallTranscriptSheet } from '../MobileVoiceCallTranscriptSheet';
import type { MobileVoiceCallSnapshot } from '../MobileVoiceCallController';
import { mobileVoiceCallStore as store } from '../mobileVoiceCallStore';

const probes = vi.hoisted(() => ({ textRenders: new Map<string, number>() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  type Props = { children?: ReactNode; visible?: boolean };
  type PressableProps = Props & { accessibilityLabel?: string; onPress?: () => void };
  return {
    Platform: { OS: 'ios', select: (options: { ios: unknown }) => options.ios },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    Modal: ({ children, visible }: Props) =>
      visible ? createElement('main', null, children) : null,
    View: ({ children }: Props) => createElement('div', null, children),
    ScrollView: ({ children }: Props) => createElement('section', null, children),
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

it('preserves and renders every handoff for a turn with multiple handoffs in the live transcript sheet', () => {
  const callRecord: RemoteVoiceCallRecord = {
    callId: 'call-multi',
    startedAt: 1_000,
    turns: [
      {
        id: 'turn-0',
        role: 'user',
        text: '查一下明天的天气，再给小王发消息说会议改到三点',
        createdAt: 1_100,
        complete: true,
      },
    ],
    handoffs: [
      {
        id: 'voice-task:call-multi:turn-0',
        inputId: 'turn-0',
        text: '查一下明天的天气',
        state: 'failed',
      },
      {
        id: 'voice-task:call-multi:2:turn-0',
        inputId: 'turn-0',
        text: '给小王发消息说会议改到三点',
        state: 'accepted',
      },
      {
        id: 'voice-task:call-multi:orphan',
        inputId: 'missing-turn',
        text: '补发任务一',
        state: 'completed',
      },
      {
        id: 'voice-task:call-multi:2:orphan',
        inputId: 'missing-turn',
        text: '补发任务二',
        state: 'failed',
      },
    ],
  };
  store.setTargetAndSnapshot(callTarget, makeSnapshot({ callRecord }));
  store.openTranscript();
  const view = render(<MobileVoiceCallTranscriptSheet />);
  expect(view.getByText('查一下明天的天气 · message.voiceCall.handoff.failed')).toBeTruthy();
  expect(view.getByText('给小王发消息说会议改到三点 · message.voiceCall.handoff.accepted')).toBeTruthy();
  expect(view.getByText('补发任务一')).toBeTruthy();
  expect(view.getByText('message.voiceCall.handoff.completed')).toBeTruthy();
  expect(view.getByText('补发任务二')).toBeTruthy();
  expect(view.getByText('message.voiceCall.handoff.failed')).toBeTruthy();
});

it('displays serverModel over the tier label when confirmed and falls back when cleared', async () => {
  store.setTargetAndSnapshot(
    callTarget,
    makeSnapshot({
      modelName: 'Cindy Realtime',
      serverModel: 'gpt-realtime-2-2026-09-01',
    }),
  );
  store.openTranscript();
  const view = render(<MobileVoiceCallTranscriptSheet />);
  expect(view.getByText('gpt-realtime-2-2026-09-01')).toBeTruthy();
  expect(view.queryByText('message.voiceCall.settings.cindyStandard')).toBeNull();

  await act(async () => {
    store.setTargetAndSnapshot(
      callTarget,
      makeSnapshot({
        modelName: 'Cindy Realtime',
        serverModel: undefined,
      }),
    );
  });
  expect(view.getByText('message.voiceCall.settings.cindyStandard')).toBeTruthy();
  expect(view.queryByText('gpt-realtime-2-2026-09-01')).toBeNull();
});
