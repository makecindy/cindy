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
    View, Pressable, ScrollView: View, Modal: View, ActivityIndicator: View,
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
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => el('span', { 'data-testid': testID }, children), TextInput: () => null }));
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
vi.mock('@/session/botGroupCopy', () => ({ botGroupActionErrorText: (_t: unknown, error: Error, fallback: string) => error.message === 'PERMISSION_DENIED' ? 'permissionDenied' : fallback }));
vi.mock('@/session/botGroupRemote', () => ({ BOT_GROUP_TEAMMATES_COLLECTION_ID: 'teammates', botGroupMemberAvatar: () => null }));
vi.mock('@/session/useAssistantComputerOptions', () => ({ useAssistantComputerOptions: () => ({ computers: null }) }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ visible, children }: any) => visible ? el('div', null, children) : null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: ({ onChange }: any) => el('button', { 'data-testid': 'members-tab', onClick: () => onChange('members') }) }));
vi.mock('@/session/GroupMaskControls', () => ({ GroupMaskAvatar: () => null }));
vi.mock('@/session/GroupNotificationSettings', () => ({ GroupNotificationSettings: () => null }));
vi.mock('@/session/groupAvatarPicker', () => ({ pickGroupAvatar: vi.fn() }));
vi.mock('@/session/SettingsGroupRows', () => ({ ActionInfoRow: ({ testID, onPress }: any) => el('button', { 'data-testid': testID, onClick: onPress }), SettingsGroup: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children), SettingsSwitchRow: () => null }));
vi.mock('@/session/useHostTeammates', () => ({ useHostTeammates: () => [] }));
vi.mock('@/session/useBotGroupSettingsManagement', () => ({ useCloudGroupCandidates: () => ({ rows: [] }) }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({}) }));
vi.mock('@/session/useHomeMode', () => ({ homeNavigationOwner: () => '' }));
vi.mock('@/session/teammatePinStore', () => ({ unpinMobileBotGroup: vi.fn() }));

const group = {
  id: 'g', name: 'Group', revision: 1, serverBacked: true, supportsJoinControl: true, pendingJoinRequestCount: 1,
  members: [{ botId: 'self', actorId: 'self', actorKind: 'human', name: 'self', role: 'owner', isSelf: true }],
} as unknown as BotGroupRemoteChatData;
const pending = { id: 'r1', groupId: 'g', status: 'pending', actorId: 'a', displayName: 'Applicant', createdAt: '' };
const page = (requests: unknown[]) => ({ result: { requests, hasMore: false, nextBefore: null }, effects: [] });

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const byId = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => { byId(id)!.click(); });
const open = async (direct: boolean, send: ReturnType<typeof vi.fn>) => {
  act(() => root.render(el(ChatGroupSettingsSheet, {
    visible: true, group, online: true, host: { deviceId: 'host' } as never, identityFor: (() => ({})) as never,
    act: direct ? vi.fn() : send, onClose: vi.fn(),
    management: direct ? { editable: true, ready: true, act: send } as never : undefined,
  })));
  await press('botGroup.settings.joinRequests');
};

it.each([['direct', true], ['through the computer', false]] as const)('offers a retry instead of an empty list when loading fails (%s)', async (_name, direct) => {
  const send = vi.fn().mockRejectedValueOnce(new Error('PERMISSION_DENIED')).mockRejectedValueOnce(new Error('Network request failed'))
    .mockResolvedValue(page([pending]));
  await open(direct, send);
  expect(byId('botGroup.joinRequests.empty')).toBeNull();
  expect(container.textContent).toContain('permissionDenied');

  await press('botGroup.joinRequests.retry');
  expect(byId('botGroup.joinRequests.empty')).toBeNull();
  expect(container.textContent).toContain('groupChat.server.loadFailed');

  await press('botGroup.joinRequests.retry');
  expect(send).toHaveBeenCalledTimes(3);
  expect(byId('botGroup.joinRequest.r1')).not.toBeNull();
  expect(byId('botGroup.joinRequests.retry')).toBeNull();
  expect(container.textContent).not.toContain('groupChat.server.loadFailed');
});

it('shows the spinner while a retry is in flight', async () => {
  let finish!: (value: unknown) => void;
  const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await open(true, send);
  await press('botGroup.joinRequests.retry');
  expect(byId('botGroup.joinRequests.loading')).not.toBeNull();
  expect(byId('botGroup.joinRequests.retry')).toBeNull();
  await act(async () => { finish(page([])); });
  expect(byId('botGroup.joinRequests.empty')).not.toBeNull();
});

it('keeps the empty state for a successful empty response', async () => {
  await open(true, vi.fn().mockResolvedValue(page([])));
  expect(byId('botGroup.joinRequests.empty')).not.toBeNull();
  expect(byId('botGroup.joinRequests.retry')).toBeNull();
});

it('keeps the list and the save error when a decision fails', async () => {
  const send = vi.fn().mockResolvedValueOnce(page([pending])).mockRejectedValueOnce(new Error('offline'));
  await open(true, send);
  await press('botGroup.joinRequest.r1.approve');
  expect(byId('botGroup.joinRequest.r1')).not.toBeNull();
  expect(container.textContent).toContain('groupChat.groupSettings.saveFailed');
  expect(byId('botGroup.joinRequests.retry')).toBeNull();
});
