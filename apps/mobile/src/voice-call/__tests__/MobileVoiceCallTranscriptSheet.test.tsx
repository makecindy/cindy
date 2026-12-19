// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { MobileVoiceCallTranscriptSheet } from '../MobileVoiceCallTranscriptSheet';
import { mobileVoiceCallStore as store } from '../mobileVoiceCallStore';

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', () => ({
  Platform: platform,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Modal: ({ children, visible }: PropsWithChildren<{ visible: boolean }>) => visible ? <main>{children}</main> : null,
  View: ({ children, style }: PropsWithChildren<{ style: unknown }>) => {
    const { paddingLeft, paddingRight, paddingBottom } = Object.assign({}, ...[style].flat());
    return <div style={{ paddingLeft, paddingRight, paddingBottom }}>{children}</div>;
  },
  ScrollView: ({ children }: PropsWithChildren) => <article>{children}</article>,
  Pressable: ({ children, accessibilityLabel, onPress }: PropsWithChildren<{ accessibilityLabel: string; onPress(): void }>) =>
    <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 32 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: {} }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: PropsWithChildren) => <span>{children}</span> }));
vi.mock('lucide-react-native', () => ({
  Hand: 'i', Mic: 'i', MicOff: 'i', PhoneOff: 'i', RefreshCw: 'i', SlidersHorizontal: 'i', X: 'i',
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

const hinge = { kind: 'division', x: 468, y: 0, width: 24, height: 720 } as const;
const windowGeometry: WindowGeometry = {
  width: 960, height: 720, insets: { left: 0, right: 0, top: 0, bottom: 32 },
  barEdge: 'none', regularHeight: true, regularWidth: true, reservedRegionsSupported: true, regions: [hinge],
};
function sheet(overrides: Partial<WindowGeometry> = {}) {
  return <GeometryContext.Provider value={{ ...windowGeometry, ...overrides }}>
    <MobileVoiceCallTranscriptSheet />
  </GeometryContext.Provider>;
}

beforeEach(() => {
  platform.OS = 'android';
  store.setTargetAndSnapshot({ deviceId: 'device', sessionId: 'session', botName: 'Cindy', deviceName: 'desktop' }, {
    ...store.getState().snapshot, phase: 'speaking', callId: 'call', transcript: 'Live draft',
    callRecord: { callId: 'call', startedAt: 1, handoffs: [],
      turns: [{ id: 'turn', role: 'user', text: 'Earlier question', at: 1 }] },
  });
  store.openTranscript();
});
afterEach(() => { cleanup(); store.reset(); });

it('keeps the transcript and call actions together while folding and unfolding a live call', () => {
  const interrupt = vi.fn(), toggleMute = vi.fn(), end = vi.fn();
  store.bindHost({ start: vi.fn(), interrupt, toggleMute, end, finishUtterance: vi.fn(),
    cancelExitCountdown: vi.fn(), retry: vi.fn(), refreshQuestion: vi.fn() });
  const view = render(sheet({ regions: [] }));
  const content = view.getByRole('main').firstElementChild as HTMLElement;
  const transcript = view.getByRole('article');
  view.rerender(sheet());
  expect(content.style.paddingLeft).toBe('492px');
  expect(content.style.paddingBottom).toBe('32px');
  expect(content.contains(view.getByText('Earlier question'))).toBe(true);
  expect(view.getAllByRole('button').every((button) => content.contains(button))).toBe(true);
  const press = (action: string) => fireEvent.click(view.getByLabelText('message.voiceCall.actions.' + action));
  press('interrupt');
  expect(interrupt).toHaveBeenCalledOnce();
  view.rerender(sheet({ regions: [{ ...hinge, x: 620 }], insets: { ...windowGeometry.insets, left: 12 } }));
  expect([content.style.paddingLeft, content.style.paddingRight]).toEqual(['12px', '340px']);
  press('mute');
  expect(toggleMute).toHaveBeenCalledOnce();
  view.rerender(sheet({ regions: [] }));
  expect([content.style.paddingLeft, content.style.paddingRight]).toEqual(['', '']);
  expect(view.getByRole('article')).toBe(transcript);
  expect(transcript.contains(view.getByText('Live draft'))).toBe(true);
  expect(end).not.toHaveBeenCalled();
  press('end');
  expect(end).toHaveBeenCalledOnce();
  expect(view.queryByRole('main')).toBeNull();
});

it('uses the wider safe side of a separating crease even with unequal side insets', () => {
  const view = render(sheet({ regions: [{ ...hinge, width: 0 }],
    insets: { ...windowGeometry.insets, left: 4, right: 40 } }));
  const content = view.getByRole('main').firstElementChild as HTMLElement;
  expect([content.style.paddingLeft, content.style.paddingRight]).toEqual(['4px', '492px']);
});

it.each<[string, string, Partial<WindowGeometry>]>([
  ['phone', 'android', { width: 390, regularWidth: false, regions: [] }],
  ['horizontal fold', 'android', { regions: [{ ...hinge, x: 0, width: 960, y: 344, height: 12 }] }],
  ['flat tablet', 'android', { regions: [] }],
  ['iOS sheet', 'ios', {}],
])('preserves the original horizontal layout: %s', (_, os, geometry) => {
  platform.OS = os;
  const view = render(sheet(geometry));
  const content = view.getByRole('main').firstElementChild as HTMLElement;
  expect([content.style.paddingLeft, content.style.paddingRight]).toEqual(['', '']);
});
