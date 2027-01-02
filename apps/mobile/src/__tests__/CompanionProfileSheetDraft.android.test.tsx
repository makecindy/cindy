// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  account: 1, sheet: {} as any, inputs: {} as Record<string, any>, buttons: {} as Record<string, any>, pressables: {} as Record<string, any>,
  alert: vi.fn(), read: vi.fn(), openLink: vi.fn(), invoke: vi.fn(), close: vi.fn(),
  replyTarget: undefined as { value: boolean; onValueChange: (value: boolean) => void } | undefined,
  chatReplyTarget: false,
  getPreference: vi.fn(async () => null),
  setPreference: vi.fn<() => Promise<void>>(),
  removePreference: vi.fn<() => Promise<void>>(),
}));
vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    Platform: { OS: 'android' }, StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 }, View: 'div', Alert: { alert: h.alert }, Image: 'img', ScrollView: 'div', Switch: () => null,
    ActivityIndicator: () => null,
    Pressable: (p: any) => {
      if (p.accessibilityLabel) h.pressables[p.accessibilityLabel] = p;
      if (p.testID) h.pressables[p.testID] = p;
      return el('div', null, typeof p.children === 'function' ? p.children({ pressed: false }) : p.children);
    },
  };
});
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useIsFocused: () => true }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-id' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => Object.fromEntries(['AudioLines','Brain','Camera','Check','ChevronRight','Clock3','FileText','Hand','History','Info','Link2','MessageCircle','Monitor','Search','Settings2','Sparkles','UserRound'].map(key => [key, () => null])));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.account }) }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: () => 'Remote reason' }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, openLink: h.openLink }) }));
vi.mock('@/device-link/remoteResources', () => ({ invokeRemoteResourceAction: (...args: unknown[]) => h.invoke(...args) }));
vi.mock('@/components/AppText', () => ({ Text: 'span', TextInput: (p: any) => { h.inputs[p.accessibilityLabel] = p; return null; } }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: (p: any) => { h.buttons[p.action.label] = p.action; return null; } }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: h.getPreference, setItem: h.setPreference, removeItem: h.removePreference },
}));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: () => null, usesNativePullDownMenu: () => false,
  NativeSwitch: (props: { accessibilityLabel: string; value: boolean; onValueChange: (value: boolean) => void }) => {
    if (props.accessibilityLabel === 'devices.companionProfile.showReplyTarget') h.replyTarget = props;
    return null;
  },
}));
vi.mock('@/session/CompanionSettingsRow', () => ({ CompanionSettingsRow: (p: any) => { if (p.testID) h.pressables[p.testID] = p; return null; } }));
vi.mock('@/session/CompanionSheet', async () => {
  const { createElement: el } = await import('react');
  return { CompanionSheet: (p: any) => { h.sheet = p; return el('div', null, p.children); } };
});
vi.mock('@/session/CompanionProfileArtifacts', () => ({ CompanionProfileArtifacts: () => null }));
vi.mock('@/session/CompanionChannelTasks', () => ({ CompanionChannelTasks: () => null }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/session/companionProfileData', async original => ({ ...await original<object>(), loadCompanionProfile: (...args: unknown[]) => h.read(...args) }));
vi.mock('@/session/CompanionChoice', () => ({ CompanionChoice: () => null }));
vi.mock('@/session/CompanionMemoryPage', () => ({ CompanionMemoryPage: () => null }));
vi.mock('@/session/useCompanionMemory', () => ({ useCompanionMemory: () => ({ busy: false, dirty: false, flush: async () => true, back: async () => false }) }));
vi.mock('@/session/CompanionPortraitPicker', async original => ({ ...await original<object>(), CompanionPortraitPicker: () => null }));
vi.mock('@/session/CompanionProfileNativeView', () => ({ CompanionProfileNativeView: () => { throw new Error('iOS view on Android'); } }));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({ MobileVoiceSettingsSheet: () => null }));
vi.mock('@/session/CompanionCreateNativeView', () => ({ CompanionCreateNativeView: () => { throw new Error('iOS view on Android'); } }));
vi.mock('@/session/CompanionModelChain', () => ({ readCompanionModelChain: () => [], CompanionModelChain: () => null, CompanionModelPicker: () => null }));
import { CompanionProfileSheet } from '@/session/CompanionProfileSheet';
import { useCompanionReplyTargetPreference } from '@/session/companionReplyTargetPreference';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const resource = { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, display: { title: 'Cindy' }, links: [], revision: 'v1' };
const profilePanel = (disabled = false) => ({ id: 'profile', values: { name: 'Cindy' },
  action: { id: 'grant', label: 'Save', disabled, fields: [{ id: 'name', label: 'Name', kind: 'text' }] } });
let root: Root | undefined;
function ChatReplyTargetProbe() {
  h.chatReplyTarget = useCompanionReplyTargetPreference();
  return null;
}
async function render(online = true) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render([
    createElement(CompanionProfileSheet, { key: 'profile', visible: true, resource, collectionId: 'teammates', deviceId: 'host', deviceName: 'Mac', online, onClose: h.close, onOpenSearch() {} } as any),
    createElement(ChatReplyTargetProbe, { key: 'chat' }),
  ]));
}
async function openProfile() {
  await act(async () => h.pressables['companionProfile.profile'].onPress());
}
function alertButton(label: string) {
  const buttons = h.alert.mock.calls.at(-1)?.[2] as { text: string; onPress?: () => void }[];
  return buttons.find(button => button.text === label)!;
}
beforeEach(() => {
  vi.clearAllMocks(); h.inputs = {}; h.buttons = {}; h.pressables = {};
  h.read.mockResolvedValue({ resource, panels: [profilePanel()] });
  h.invoke.mockResolvedValue({ effects: [] });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; });

it('keeps a host-disabled action read-only like iOS', async () => {
  h.read.mockResolvedValue({ resource, panels: [profilePanel(true)] });
  await render(); await openProfile();
  expect(h.inputs.Name.editable).toBe(false);
  expect(h.sheet.trailingAction).toMatchObject({ label: 'devices.common.save', disabled: true });
});

it('asks to discard an offline draft on back instead of trapping the page', async () => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Unsaved'));
  await render(false);
  await act(async () => h.sheet.onBack());
  expect(h.alert).toHaveBeenCalledOnce(); expect(h.invoke).not.toHaveBeenCalled();
  alertButton('devices.common.cancel').onPress?.();
  expect(h.inputs.Name.value).toBe('Unsaved'); expect(h.sheet.onBack).toBeDefined();
  await act(async () => h.sheet.onBack());
  await act(async () => alertButton('devices.companions.automation.discard').onPress!());
  expect(h.sheet.onBack).toBeUndefined(); expect(h.close).not.toHaveBeenCalled();
});

it('closes after discarding an offline draft, and still saves an online draft first', async () => {
  await render(); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Unsaved'));
  await render(false);
  await act(async () => h.sheet.onClose());
  await act(async () => alertButton('devices.companions.automation.discard').onPress!());
  expect(h.close).toHaveBeenCalledOnce(); expect(h.invoke).not.toHaveBeenCalled();

  h.close.mockClear(); h.alert.mockClear();
  await render(true); await openProfile();
  await act(async () => h.inputs.Name.onChangeText('Saved on close'));
  await act(async () => h.sheet.onClose());
  expect(h.alert).not.toHaveBeenCalled();
  expect(h.invoke.mock.calls[0][2].input).toEqual({ name: 'Saved on close' });
  expect(h.close).toHaveBeenCalledOnce();
});

it('restores the last persisted reply-display preference without dropping a later choice', async () => {
  await render(false);
  expect(h.replyTarget?.value).toBe(false);
  expect(h.chatReplyTarget).toBe(false);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const third = Promise.withResolvers<void>();
  h.setPreference.mockReturnValueOnce(first.promise).mockReturnValueOnce(third.promise);
  h.removePreference.mockReturnValueOnce(second.promise);
  const toggle = async (value: boolean) => { await act(async () => h.replyTarget!.onValueChange(value)); };

  await toggle(true);
  await toggle(false);
  await toggle(true);
  expect(h.setPreference).toHaveBeenCalledTimes(1);
  expect(h.removePreference).not.toHaveBeenCalled();
  await act(async () => first.reject(new Error('synthetic AsyncStorage write failure')));
  expect(h.removePreference).toHaveBeenCalledTimes(1);
  expect(h.replyTarget?.value).toBe(true);
  expect(h.chatReplyTarget).toBe(true);
  await act(async () => second.resolve());
  expect(h.setPreference).toHaveBeenCalledTimes(2);
  await act(async () => third.resolve());
  expect(h.replyTarget?.value).toBe(true);
  expect(h.chatReplyTarget).toBe(true);

  const fourth = Promise.withResolvers<void>();
  h.removePreference.mockReturnValueOnce(fourth.promise);
  await toggle(false);
  expect(h.replyTarget?.value).toBe(false);
  expect(h.chatReplyTarget).toBe(false);
  await act(async () => fourth.reject(new Error('synthetic AsyncStorage write failure')));
  expect(h.replyTarget?.value).toBe(true);
  expect(h.chatReplyTarget).toBe(true);
  expect(h.invoke).not.toHaveBeenCalled();

  h.removePreference.mockResolvedValueOnce(undefined);
  await toggle(false);
  expect(h.replyTarget?.value).toBe(false);
  expect(h.chatReplyTarget).toBe(false);
});
