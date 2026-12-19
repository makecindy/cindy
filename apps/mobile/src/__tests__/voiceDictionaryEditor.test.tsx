// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEVICE_LINK_VOICE_DICTIONARY_MUTATE_CHANNEL } from '@cindy/maker-shared/device-link-contract';
import VoiceDictionaryScreen from '../../app/settings/voice-dictionary';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  hosts: [{ deviceId: 'desktop', online: true }],
  aliases: Array.from({ length: 20 }, (_, n) => ({ text: 'alias-' + n, count: 20 - n })),
}));

type Box = { children?: ReactNode; testID?: string; style?: { flexWrap?: string; maxHeight?: string; flexGrow?: number } };
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  KeyboardAvoidingView: 'div',
  Modal: ({ visible, children }: Box & { visible: boolean }) => visible ? <div role="dialog">{children}</div> : null,
  View: ({ children, style }: Box) => <div data-wrap={style?.flexWrap}>{children}</div>,
  ScrollView: ({ children, style, keyboardShouldPersistTaps }: Box & { keyboardShouldPersistTaps: string }) =>
    <section data-max={style?.maxHeight} data-grow={style?.flexGrow} data-taps={keyboardShouldPersistTaps}>{children}</section>,
  Pressable: ({ children, testID, onPress, disabled }: Box & { onPress(): void; disabled?: boolean }) =>
    <button data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>,
  FlatList: ({ data, renderItem, ListHeaderComponent }: { data: unknown[]; renderItem(arg: { item: unknown }): ReactNode; ListHeaderComponent: ReactNode }) =>
    <>{ListHeaderComponent}{data.map((item, index) => <div key={index}>{renderItem({ item })}</div>)}</>,
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: Box) => children }));
vi.mock('expo-router', () => ({ useRouter: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: Box) => <span>{children}</span>,
  TextInput: ({ testID, value, onChangeText }: Box & { value: string; onChangeText(text: string): void }) =>
    <textarea data-testid={testID} value={value} onChange={event => onChangeText(event.target.value)} />,
}));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: () => null, simpleScrollInsetProps: {}, simpleScrollScreenSafeAreaEdges: () => [],
}));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => object) => make({}) }));
vi.mock('@/session/SettingsGroupRows', () => ({ useSettingsRowStyles: () => ({}) }));
vi.mock('@/session/settingsDeviceDirectory', () => ({ useSettingsDeviceDirectory: () => ({ desktopDevices: h.hosts }) }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({ invoke: h.invoke }) }));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  hydrateAllCachedMobileVoiceDictionaries: async () => [],
  hydrateMobileVoiceDictionary: async () => {},
  refreshMobileVoiceDictionary: async () => {},
  subscribeMobileVoiceDictionaryCache: () => () => {},
  applyMobileVoiceDictionarySnapshot: async () => {},
  readCachedMobileVoiceDictionarySnapshot: () => ({ fetchedAt: 1, entries: [{ text: 'Cindy', aliases: h.aliases }] }),
}));

const find = (id: string) => screen.getByTestId('settings.voiceDictionary.' + id);
async function open(id: string) {
  await act(async () => { render(<VoiceDictionaryScreen />); });
  fireEvent.click(find(id));
}
afterEach(() => { cleanup(); h.invoke.mockReset(); });

it('keeps the add form and validation inside one bounded scroll area in a short Android window', async () => {
  await open('add');
  fireEvent.click(find('editor.save'));
  const error = screen.getByText('settings.voiceDictionary.termRequired');
  const card = find('editor.term').closest('section');
  expect(card?.dataset).toMatchObject({ max: '90%', grow: '0', taps: 'handled' });
  for (const node of [find('editor.aliases'), error, find('editor.cancel'), find('editor.save')]) {
    expect(card?.contains(node)).toBe(true);
  }
  expect(h.invoke).not.toHaveBeenCalled();
  fireEvent.click(find('editor.cancel'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('lets edit actions wrap in narrow panes and saves every alias from a long entry', async () => {
  await open('entry.cindy');
  const save = find('editor.save');
  const actions = find('editor.delete').parentElement!;
  expect(actions.dataset.wrap).toBe('wrap');
  expect(save.parentElement?.dataset.wrap).toBe('wrap');
  expect(find('editor.aliases').closest('section')?.contains(actions)).toBe(true);
  fireEvent.change(find('editor.term'), { target: { value: 'Cindy Plus' } });
  h.invoke.mockResolvedValue({ ok: true, snapshot: { entries: [] } });
  await act(async () => { fireEvent.click(save); });
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith('desktop', DEVICE_LINK_VOICE_DICTIONARY_MUTATE_CHANNEL, [
    { action: 'edit', originalText: 'Cindy', text: 'Cindy Plus', aliases: h.aliases.map(alias => alias.text) },
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();
});
