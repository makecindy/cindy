// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { VoicePreviewState } from '../useVoicePreview';

const h = vi.hoisted(() => ({
  device: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  state: null as unknown,
}));

vi.mock('../useVoicePreview', () => ({
  useVoicePreview: (deviceId: string | undefined) => {
    h.device(deviceId);
    return { start: h.start, state: h.state, stop: h.stop };
  },
}));
vi.mock('react-native', () => ({
  ActivityIndicator: () => <i data-testid="spinner" />,
  FlatList: ({ data, renderItem, ListEmptyComponent, ListFooterComponent }: {
    data: { key: string }[];
    renderItem(input: { item: { key: string } }): ReactNode;
    ListEmptyComponent: ReactNode;
    ListFooterComponent: ReactNode;
  }) => (
    <div>
      {data.length ? data.map((item) => <div key={item.key}>{renderItem({ item })}</div>) : ListEmptyComponent}
      {ListFooterComponent}
    </div>
  ),
  Pressable: ({ accessibilityLabel, children, onPress, testID }: {
    accessibilityLabel?: string; children: ReactNode; onPress(): void; testID: string;
  }) => <button aria-label={accessibilityLabel} data-testid={testID} onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0, top: 0 }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { voice?: string }) => [key, values?.voice].filter(Boolean).join(' '),
  }),
}));
vi.mock('lucide-react-native', () => ({
  Check: () => null, Search: () => null, Square: () => <i data-testid="stop" />, Volume2: () => <i data-testid="speaker" />,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
  TextInput: () => null,
}));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ onBack, pinnedTop, renderScrollContent }: {
    onBack?(): void; pinnedTop: ReactNode; renderScrollContent(props: object): ReactNode;
  }) => <>{onBack ? <button data-testid="back" onClick={onBack} /> : null}{pinnedTop}{renderScrollContent({})}</>,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
}));

import { VoiceChoiceSheet, type VoiceChoiceSheetContent } from '../VoiceChoiceSheet';

const selectionFor = (voice: string) => voice === 'silent'
  ? null
  : { mode: 'speech' as const, providerId: 'xd', modelId: 'tts', voice };
const content = (patch: Partial<VoiceChoiceSheetContent> = {}): VoiceChoiceSheetContent => ({
  id: 'voice',
  title: 'Voice',
  selectedId: 'alloy',
  sections: [{
    key: 'voices',
    choices: [{ id: 'alloy', title: 'Alloy' }, { id: 'coral', title: 'Coral' }, { id: 'silent', title: 'Silent' }],
  }],
  note: 'cost',
  preview: { deviceId: 'mac', selectionFor },
  onSelect: vi.fn(),
  ...patch,
});
const sheet = (next: VoiceChoiceSheetContent, visible = true, onClose = vi.fn()) => (
  <VoiceChoiceSheet content={next} onClose={onClose} onClosed={vi.fn()} visible={visible} />
);
const previewButton = (id: string) => screen.queryByTestId(`settings.voice.sheet.preview.${id}`);

beforeEach(() => {
  h.state = null;
  h.start.mockClear();
  h.stop.mockClear();
});
afterEach(cleanup);

it('previews a voice without choosing it', () => {
  const next = content();
  const onClose = vi.fn();
  render(sheet(next, true, onClose));
  expect(screen.getByLabelText('settings.voice.previewVoice Coral')).toBe(previewButton('coral'));
  expect(previewButton('silent')).toBeNull();
  fireEvent.click(previewButton('coral')!);
  expect(h.start).toHaveBeenCalledExactlyOnceWith('coral', selectionFor('coral'));
  expect(next.onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it.each<[VoicePreviewState['phase'], string]>([['preparing', 'spinner'], ['playing', 'stop']])(
  'stops the %s voice from the same button',
  (phase, icon) => {
    h.state = { id: 'coral', phase };
    render(sheet(content()));
    const button = screen.getByLabelText('settings.voice.stopPreviewVoice Coral');
    expect(button.querySelector(`[data-testid="${icon}"]`)).not.toBeNull();
    expect(previewButton('alloy')!.querySelector('[data-testid="speaker"]')).not.toBeNull();
    fireEvent.click(button);
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.start).not.toHaveBeenCalled();
  },
);

it('stops the preview when a voice is chosen or the sheet starts closing', () => {
  const next = content();
  const onClose = vi.fn();
  const view = render(sheet(next, true, onClose));
  fireEvent.click(screen.getByTestId('settings.voice.sheet.option.coral'));
  expect(h.stop).toHaveBeenCalledOnce();
  expect(next.onSelect).toHaveBeenCalledExactlyOnceWith('coral');
  expect(onClose).toHaveBeenCalledOnce();
  view.rerender(sheet(next, false, onClose));
  expect(h.stop).toHaveBeenCalledTimes(2);
});

it('replaces the note with the reason a preview failed', () => {
  const view = render(sheet(content()));
  expect(screen.getByTestId('settings.voice.sheet.note').textContent).toBe('cost');
  h.state = { id: 'coral', phase: 'failed', failure: 'busy' };
  view.rerender(sheet(content()));
  expect(screen.getByTestId('settings.voice.sheet.note').textContent).toBe('settings.voice.previewBusy');
  expect(screen.getByLabelText('settings.voice.previewVoice Coral')).toBeTruthy();
});

it('shows no preview buttons without computer support', () => {
  render(sheet(content({ note: undefined, preview: undefined })));
  expect(previewButton('coral')).toBeNull();
  expect(screen.queryByTestId('settings.voice.sheet.note')).toBeNull();
  expect(h.device).toHaveBeenLastCalledWith(undefined);
});
