// @vitest-environment jsdom
import { act, createElement as el, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { ChatGroupSettingsSheet } from '@/session/ChatGroupSettingsSheet';

vi.mock('react-native', () => {
  const View = ({ children, testID, importantForAccessibility, ref }: any) => el('div', {
    ref, 'data-testid': testID, 'aria-hidden': importantForAccessibility === 'no-hide-descendants' ? true : undefined,
  }, children);
  const Pressable = ({ children, testID, onPress, accessibilityLabel, disabled, ref }: any) => el('button', {
    ref, 'data-testid': testID, 'aria-label': accessibilityLabel, onClick: onPress, disabled,
  }, children);
  return {
    View, Pressable, ScrollView: View, Modal: View, ActivityIndicator: () => null,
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
vi.mock('@cindy/device-link', () => ({ resolveRemoteText: () => '' }));
vi.mock('@/theme', async () => ({ ...await vi.importActual<object>('@/theme/tokens'), useThemedStyles: () => ({}), useTheme: () => ({ colors: {} }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => el('span', null, children), TextInput: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null, MainWindowRowButton: () => null }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/components/FilterReminderDot', () => ({ FilterReminderDot: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/nativeModalPresentation', () => ({ useNativeSheetPresentation: () => {} }));
vi.mock('@/platform/chrome/useNativeMenuReminderImage', () => ({ useNativeMenuReminderImage: () => undefined }));
vi.mock('@/platform/chrome', () => ({ showConfirm: vi.fn() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: null, accountGeneration: 1 }) }));
vi.mock('@/chat/chatServerClient', () => ({ chatMemberAvatar: () => null }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => ({}) }));
vi.mock('@/device-link/remoteResourceAvailability', () => ({ readRemoteCollectionCache: () => [] }));
vi.mock('@/session/BotGroupAvatars', () => ({ BOT_GROUP_ROW_AVATAR_SIZE: 32, BotGroupAvatar: () => null, BotGroupDuoAvatar: () => null }));
vi.mock('@/session/botGroupCopy', () => ({ botGroupActionErrorText: () => '' }));
vi.mock('@/session/botGroupRemote', () => ({ BOT_GROUP_TEAMMATES_COLLECTION_ID: 'teammates', botGroupMemberAvatar: () => null }));
vi.mock('@/session/useAssistantComputerOptions', () => ({ useAssistantComputerOptions: () => ({ computers: null }) }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ visible, children }: any) => visible ? el('div', null, children) : null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: ({ onChange }: any) => el('button', { 'data-testid': 'members-tab', onClick: () => onChange('members') }) }));
vi.mock('@/session/GroupMaskControls', () => ({ GroupMaskAvatar: () => null }));
vi.mock('@/session/GroupNotificationSettings', () => ({ GroupNotificationSettings: () => null }));
vi.mock('@/session/groupAvatarPicker', () => ({ pickGroupAvatar: vi.fn() }));
vi.mock('@/session/SettingsGroupRows', () => ({ ActionInfoRow: () => null, SettingsGroup: () => null, SettingsSwitchRow: () => null }));
vi.mock('@/session/useHostTeammates', () => ({ useHostTeammates: () => [] }));
vi.mock('@/session/useBotGroupSettingsManagement', () => ({ useCloudGroupCandidates: () => ({ rows: [] }) }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({}) }));
vi.mock('@/session/useHomeMode', () => ({ homeNavigationOwner: () => '' }));
vi.mock('@/session/teammatePinStore', () => ({ unpinMobileBotGroup: vi.fn() }));

const person = (id: string, extra: object = {}) => ({ botId: id, actorId: id, actorKind: 'human', name: id, role: 'member', ...extra });
const group = {
  id: 'g', name: 'Group', revision: 1, serverBacked: true,
  members: [
    person('self', { role: 'owner', isSelf: true, external: true }),
    person('outside', { external: true }),
    person('inside'),
    person('visitor', { role: 'guest' }),
  ],
} as unknown as BotGroupRemoteChatData;

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`)!;

it('keeps the visible external badge in the Android member action name', () => {
  act(() => root.render(el(ChatGroupSettingsSheet, {
    visible: true, group, online: true, host: { deviceId: 'host' } as never, identityFor: (() => ({})) as never,
    act: vi.fn(), onClose: vi.fn(), management: { editable: true, ready: true, act: vi.fn() } as never,
  })));
  act(() => (byId('members-tab') as HTMLButtonElement).click());

  const outside = byId('botGroup.settings.memberMenu.outside');
  expect(outside.querySelector('[aria-hidden] [data-testid="botGroup.externalBadge"]')).not.toBeNull();
  expect(outside.getAttribute('aria-label')).toBe('outside, groupChat.externalBadge');
  expect(byId('botGroup.settings.memberMenu.inside').getAttribute('aria-label')).toBe('inside');
  expect(byId('botGroup.settings.memberMenu.visitor').getAttribute('aria-label')).toBe('visitor');
  expect(container.querySelector('[data-testid="botGroup.settings.memberMenu.self"]')).toBeNull();
  expect(byId('botGroup.settings.member.self').getAttribute('aria-label')).toBe('self, groupChat.externalBadge, groupChat.settings.roles.owner');
});

it.each([
  { role: 'owner', filled: false, direct: true },
  { role: 'admin', filled: true, direct: true },
  { role: 'member', filled: true, direct: true },
  { role: 'member', filled: false, direct: true },
  { role: 'admin', filled: true, direct: false },
  { role: 'admin', filled: false, direct: false },
] as const)('shows only available group info for $role when filled=$filled and direct=$direct', ({ role, filled, direct }) => {
  const data = {
    ...group,
    supportsSettingsManagement: true,
    members: [{ ...group.members[0]!, role }],
    ...(filled ? { topic: 'Release topic', description: 'Release description' } : {}),
  };
  act(() => root.render(el(ChatGroupSettingsSheet, {
    visible: true, group: data, online: true, host: { deviceId: 'host' } as never, identityFor: (() => ({})) as never,
    act: vi.fn(), onClose: vi.fn(),
    ...(direct ? { management: { editable: role !== 'member', ready: true, act: vi.fn() } as never } : {}),
  })));

  const about = container.querySelector('[data-testid="botGroup.settings.about"]');
  const edit = container.querySelector('[data-testid="botGroup.settings.editAbout"]');
  expect(!!about).toBe(filled || (direct && role !== 'member'));
  if (!about) return;
  const title = direct ? 'groupChat.groupSettings.info' : 'groupChat.groupSettings.about';
  expect(Array.from(about.querySelectorAll('span')).some(text => text.textContent === title)).toBe(true);
  expect(edit?.getAttribute('aria-label')).toBe(role === 'member' ? undefined : 'groupChat.groupSettings.edit');
  if (filled) {
    expect(about.textContent).toContain('Release topic');
    expect(about.textContent).toContain('Release description');
  } else {
    expect(about.textContent).toContain('groupChat.groupSettings.infoEmpty');
  }
});
