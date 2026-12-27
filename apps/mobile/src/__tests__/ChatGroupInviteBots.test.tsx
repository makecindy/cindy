// @vitest-environment jsdom
import { act, createElement as el, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { ChatGroupSettingsSheet } from '@/session/ChatGroupSettingsSheet';

const h = vi.hoisted(() => {
  const cloud = vi.fn(), computer = vi.fn(), snapshot = vi.fn();
  return { cloud, computer, snapshot, auth: { user: { id: 'me' }, accountGeneration: 1 }, link: { invoke: vi.fn(), openLink: vi.fn(async () => {}) },
    chat: { owner: 'me', enabled: true, current: () => true, client: { actors: cloud } } };
});
vi.mock('react-native', () => {
  const View = ({ children, testID, importantForAccessibility, ref }: any) => el('div', {
    ref, 'data-testid': testID, 'aria-hidden': importantForAccessibility === 'no-hide-descendants' ? true : undefined,
  }, children);
  const Pressable = ({ children, testID, onPress, accessibilityLabel, disabled, ref }: any) => el('button', {
    ref, 'data-testid': testID, 'aria-label': accessibilityLabel, onClick: onPress, disabled,
  }, children);
  return {
    View, Pressable, ScrollView: View, Modal: View, ActivityIndicator: () => el('i', { 'data-testid': 'spinner' }),
    Animated: { View, Value: class {}, timing: () => ({ start() {} }) }, Easing: { bezier: () => null },
    Dimensions: { get: () => ({ width: 390, height: 844 }) }, useWindowDimensions: () => ({ width: 390, height: 844 }),
    Platform: { OS: 'android' }, NativeModules: {}, UIManager: {},
    StyleSheet: { create: (value: unknown) => value },
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => Object.fromEntries(['AtSign', 'Camera', 'Check', 'ChevronLeft', 'ChevronRight', 'Ellipsis', 'Minus', 'Plus', 'Reply', 'SlidersHorizontal', 'UserCheck', 'UserPlus'].map(name => [name, () => null])));
vi.mock('@react-native-menu/menu', () => ({ MenuView: () => null }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@cindy/device-link', () => ({ resolveRemoteText: (text: string) => text }));
vi.mock('@/theme', async () => ({ ...await vi.importActual<object>('@/theme/tokens'), useThemedStyles: () => ({}), useTheme: () => ({ colors: {} }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => el('span', { 'data-testid': testID }, children),
  TextInput: ({ testID, value, onChangeText }: any) => el('input', { 'data-testid': testID, value, onChange: (event: any) => onChangeText(event.target.value) }) }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null, MainWindowRowButton: () => null }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/components/FilterReminderDot', () => ({ FilterReminderDot: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/nativeModalPresentation', () => ({ useNativeSheetPresentation: () => {} }));
vi.mock('@/platform/chrome/useNativeMenuReminderImage', () => ({ useNativeMenuReminderImage: () => undefined }));
vi.mock('@/platform/chrome', () => ({ showConfirm: vi.fn() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/chat/chatServerClient', () => ({ chatMemberAvatar: () => ({}) }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => h.chat }));
vi.mock('@/device-link/remoteResourceAvailability', () => ({ readRemoteCollectionCache: () => [] }));
vi.mock('@/session/BotGroupAvatars', () => ({ BOT_GROUP_ROW_AVATAR_SIZE: 32, BotGroupAvatar: () => null, BotGroupDuoAvatar: () => null }));
vi.mock('@/session/botGroupCopy', () => ({ botGroupActionErrorText: (_t: unknown, _error: unknown, fallback: string) => fallback }));
vi.mock('@/session/botGroupRemote', () => ({ BOT_GROUP_TEAMMATES_COLLECTION_ID: 'teammates', botGroupMemberAvatar: () => null }));
vi.mock('@/session/useAssistantComputerOptions', () => ({ useAssistantComputerOptions: () => ({ computers: null }) }));
vi.mock('@/session/BotGroupMenu', async original => ({ ...await original<object>(), BotGroupMenu: ({ children, testID, sections, onSelect }: any) => el('div', { 'data-testid': testID },
  children(() => {}), sections.flatMap((section: any) => section.options).map((option: any) => el('button', { key: option.id, 'data-testid': `${testID}.${option.id}`, onClick: () => onSelect(option.id) }))) }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ visible, children }: any) => visible ? el('div', null, children) : null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: ({ onChange }: any) => el('button', { 'data-testid': 'members-tab', onClick: () => onChange('members') }) }));
vi.mock('@/session/GroupMaskControls', () => ({ GroupMaskAvatar: () => null }));
vi.mock('@/session/GroupNotificationSettings', () => ({ GroupNotificationSettings: () => null }));
vi.mock('@/session/groupAvatarPicker', () => ({ pickGroupAvatar: vi.fn() }));
vi.mock('@/session/SettingsGroupRows', () => ({ ActionInfoRow: ({ testID, onPress }: any) => el('button', { 'data-testid': testID, onClick: onPress }), SettingsGroup: ({ children }: any) => el('div', null, children), SettingsSwitchRow: () => null }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'op' }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => h.link }));
vi.mock('@/device-link/remoteResourceCache', () => ({ readRemoteResourceSnapshot: h.snapshot }));
vi.mock('@/device-link/remoteResources', () => ({
  listRemoteCollection: h.computer, normalizeRemoteCollectionItems: (response: { items: unknown[] }) => response.items,
}));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({}) }));
vi.mock('@/session/useHomeMode', () => ({ homeNavigationOwner: () => '' }));
vi.mock('@/session/teammatePinStore', () => ({ unpinMobileBotGroup: vi.fn() }));

const group = {
  id: 'g', name: 'Group', revision: 1, serverBacked: true, supportsSettingsManagement: true, canInviteBots: true,
  members: [{ botId: 'self', actorId: 'self', actorKind: 'human', name: 'self', role: 'owner', isSelf: true }],
} as unknown as BotGroupRemoteChatData;
const local = { ref: { kind: 'bot', id: 'local', collectionId: 'teammates' }, display: { title: 'Local buddy' } };
const remote = { id: 'actor-remote', kind: 'bot', externalId: 'remote', name: 'Remote buddy', avatar: null, homeDeviceId: 'other' };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  h.cloud.mockReset(); h.computer.mockReset(); h.snapshot.mockReset().mockResolvedValue({ items: {} });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const byId = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => { byId(id)!.click(); });
const invite = (id: string) => byId(`botGroup.settings.inviteBot.${id}`);
const RETRY = 'botGroup.settings.inviteRetry';
const PARTIAL = 'session.recovery.partial', FAILED = 'session.recovery.listFailed', SAVE_FAILED = 'groupChat.groupSettings.saveFailed';
const open = async (send = vi.fn(), direct = false) => {
  await act(async () => root.render(el(ChatGroupSettingsSheet, {
    visible: true, group, online: true, host: { deviceId: 'pc', deviceName: 'PC' }, identityFor: (() => ({})) as never,
    act: direct ? vi.fn() : send, onClose: vi.fn(),
    management: direct ? { editable: true, ready: true, act: send } as never : undefined,
  })));
  await press('botGroup.settings.invite.bots');
  return send;
};

it('reports a failed read and reloads both sources', async () => {
  h.cloud.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([remote]);
  h.computer.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ items: [local] });
  await open();
  expect(container.textContent).toContain(FAILED);
  expect(container.textContent).not.toContain(SAVE_FAILED);
  await press(RETRY);
  expect(invite('local')).not.toBeNull();
  expect(invite('remote')).not.toBeNull();
  expect(byId(RETRY)).toBeNull();
  expect(container.textContent).not.toContain(FAILED);
});

it.each([['cloud', 'local', 'remote'], ['computer', 'remote', 'local']] as const)(
  'keeps the loaded half usable and retries only the %s half', async (broken, loaded, missing) => {
    const other = broken === 'cloud' ? 'computer' : 'cloud';
    h.cloud.mockResolvedValue([remote]); h.computer.mockResolvedValue({ items: [local] });
    h[broken].mockReset().mockRejectedValueOnce(new Error('down'));
    let finish!: (value: unknown) => void;
    h[broken].mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let settle!: (value: unknown) => void;
    const send = await open(vi.fn(() => new Promise(resolve => { settle = resolve; })));
    expect(container.textContent).toContain(PARTIAL);
    expect(invite(loaded)!.disabled).toBe(false);

    await press(RETRY);
    expect(byId(RETRY)).toBeNull();
    expect(byId('spinner')).not.toBeNull();
    expect(h[broken]).toHaveBeenCalledTimes(2);
    expect(h[other]).toHaveBeenCalledTimes(1);

    await press(`botGroup.settings.inviteBot.${loaded}`);
    expect(invite(loaded)!.disabled).toBe(true);
    await press(`botGroup.settings.inviteBot.${loaded}`);
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => { finish(broken === 'cloud' ? [remote] : { items: [local] }); });
    expect(invite(loaded)).not.toBeNull();
    expect(invite(missing)!.disabled).toBe(true);
    expect(container.textContent).not.toContain(PARTIAL);
    await act(async () => { settle({}); });
  });

it('keeps cached computer buddies usable while saying the refresh failed', async () => {
  h.snapshot.mockResolvedValue({ items: { teammates: [{ key: 'cached', host: { deviceId: 'pc', deviceName: 'PC' }, item: local }] } });
  h.cloud.mockResolvedValue([remote]);
  let fail!: (error: Error) => void;
  h.computer.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; })).mockResolvedValueOnce({ items: [local] });
  await open();
  await act(async () => { fail(new Error('down')); });
  expect(container.textContent).toContain(PARTIAL);
  expect(invite('local')!.disabled).toBe(false);
  await press(RETRY);
  expect(container.textContent).not.toContain(PARTIAL);
  expect(h.cloud).toHaveBeenCalledTimes(1);
});

it('offers another retry when the retry fails too', async () => {
  h.cloud.mockRejectedValue(new Error('down')); h.computer.mockResolvedValue({ items: [local] });
  await open();
  await press(RETRY);
  expect(container.textContent).toContain(PARTIAL);
  expect(byId(RETRY)).not.toBeNull();
  expect(invite('local')).not.toBeNull();
});

it('does not claim every buddy is in the group when half of the list is missing', async () => {
  h.cloud.mockRejectedValue(new Error('down'));
  h.computer.mockResolvedValue({ items: [{ ...local, ref: { ...local.ref, id: 'self' } }] });
  await open();
  expect(container.textContent).toContain(PARTIAL);
  expect(container.textContent).not.toContain('groupChat.groupSettings.inviteBotsAllIn');
});

it('retries a directly managed group from the cloud only and keeps the search text', async () => {
  h.cloud.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([remote]);
  await open(vi.fn(), true);
  expect(container.textContent).toContain(FAILED);
  const search = container.querySelector<HTMLInputElement>('[data-testid="botGroup.settings.inviteSearch"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Remote');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await press(RETRY);
  expect(search.value).toBe('Remote');
  expect(invite('actor-remote')).not.toBeNull();
  expect(h.computer).not.toHaveBeenCalled();
});

it('keeps the empty state after a successful empty read', async () => {
  h.cloud.mockResolvedValue([]); h.computer.mockResolvedValue({ items: [] });
  await open();
  expect(container.textContent).toContain('groupChat.groupSettings.noTeammates');
  expect(byId(RETRY)).toBeNull();
});

it('keeps the save error when an invitation fails', async () => {
  h.cloud.mockResolvedValue([]); h.computer.mockResolvedValue({ items: [local] });
  await open(vi.fn().mockRejectedValue(new Error('refused')));
  await press('botGroup.settings.inviteBot.local');
  expect(container.textContent).toContain(SAVE_FAILED);
  expect(invite('local')!.disabled).toBe(false);
  expect(byId(RETRY)).toBeNull();
});
