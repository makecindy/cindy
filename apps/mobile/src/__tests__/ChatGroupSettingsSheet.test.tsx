// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotGroupRemoteChatData, ChatJoinRequestItem } from '@cindy/maker-shared/botGroupChat';
import { ChatGroupSettingsSheet } from '@/session/ChatGroupSettingsSheet';

const h = vi.hoisted(() => ({
  confirm: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  act: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown) => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  return {
    View: ({ children, testID }: any) => createElement('div', { 'data-testid': testID }, children),
    Pressable: ({ children, disabled, onPress, style, testID }: any) => {
      const resolved = flatten(typeof style === 'function' ? style({ pressed: false }) : style);
      return createElement('button', { 'data-testid': testID, 'data-min-height': resolved.minHeight, disabled, onClick: onPress },
        typeof children === 'function' ? children({ pressed: false }) : children);
    },
    ActivityIndicator: ({ testID }: any) => createElement('i', { 'data-testid': testID }),
    StyleSheet: { create: (value: unknown) => value, flatten, hairlineWidth: 1 },
  };
});
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['AtSign', 'Camera', 'Check', 'Ellipsis', 'Plus', 'Reply', 'SlidersHorizontal', 'UserCheck', 'UserPlus'].map(name => [name, () => null]),
));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => options
  ? `${key}(${Object.entries(options).map(([name, value]) => `${name}=${String(value)}`).join(',')})` : key, i18n: { language: 'en' } }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }),
    useThemedStyles: (makeStyles: (colors: typeof tokens.palettes.light) => unknown) => makeStyles(tokens.palettes.light), monoFont: 'mono' };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner' }, accountGeneration: 1 }) }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => ({ uploadAvatar: vi.fn() }) }));
vi.mock('@/chat/chatServerClient', () => ({ chatMemberAvatar: () => ({ avatar: '', avatarUrl: undefined }) }));
vi.mock('@/device-link/remoteResourceAvailability', () => ({ readRemoteCollectionCache: () => [] }));
vi.mock('@/platform/chrome', () => ({ showConfirm: h.confirm, NativeSwitch: () => null }));
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return {
    Text: ({ children, testID }: any) => createElement('span', { 'data-testid': testID }, children),
    TextInput: ({ testID }: any) => createElement('input', { 'data-testid': testID }),
  };
});
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/session/BotGroupAvatars', () => ({ BOT_GROUP_ROW_AVATAR_SIZE: 32, BotGroupAvatar: () => null, BotGroupDuoAvatar: () => null }));
vi.mock('@/session/BotGroupMenu', async () => {
  const { createElement } = await import('react');
  return { BotGroupMenu: ({ children }: any) => createElement('div', null, typeof children === 'function' ? children(() => {}) : children) };
});
vi.mock('@/session/CompanionSheet', async () => {
  const { createElement } = await import('react');
  return { CompanionSheet: ({ children }: any) => createElement('div', null, children) };
});
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@/session/SettingsGroupRows', async () => {
  const { createElement } = await import('react');
  return {
    SettingsGroup: ({ children, testID }: any) => createElement('section', { 'data-testid': testID }, children),
    ActionInfoRow: ({ label, onPress, disabled, testID }: any) => createElement('button', { 'data-testid': testID, disabled, onClick: onPress }, label),
    SettingsSwitchRow: () => null,
  };
});
vi.mock('@/session/useAssistantComputerOptions', () => ({
  useAssistantComputerOptions: () => ({ computers: [], menuOptionsFor: () => [], formatTriggerLabel: () => '' }),
}));
vi.mock('@/session/useHostTeammates', () => ({ useHostTeammates: () => ({ rows: [], loading: false, failed: false }) }));
vi.mock('@/session/useBotGroupSettingsManagement', () => ({ useCloudGroupCandidates: () => ({ rows: [], loading: false, failed: false }) }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({ openTeammate: vi.fn() }) }));
vi.mock('@/session/groupAvatarPicker', () => ({ pickGroupAvatar: vi.fn(async () => null) }));

const request: ChatJoinRequestItem = {
  id: 'req-1', groupId: 'g1', status: 'pending', actorId: 'actor-1', displayName: 'Lin', sourceKind: 'invite_link',
  inviterName: 'Bo', createdAt: '2026-12-20T08:00:00.000Z', expiresAt: null,
};
const pill = (name: string) => `botGroup.joinRequest.${request.id}.${name}`;
const decisions = () => h.act.mock.calls.filter(([action]) => action === 'decide-join-request').map(([, input]) => input);
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

function group(): BotGroupRemoteChatData {
  return {
    id: 'g1', name: 'Design', revision: 7, serverBacked: true, supportsJoinControl: true, supportsSettingsManagement: true,
    members: [{ botId: 'me', actorId: 'me', name: 'Me', avatar: '', avatarColor: '', status: 'active', isSelf: true, isOwned: true, role: 'admin' }],
  } as unknown as BotGroupRemoteChatData;
}

const sheetProps = () => ({ group: group(), host: { deviceId: 'phone', deviceName: 'Phone' }, identityFor: () => ({ botId: 'me', name: 'Me' }), online: true, act: h.act, onClose: vi.fn() });

async function openRequests() {
  const view = render(<ChatGroupSettingsSheet visible {...sheetProps()} />);
  fireEvent.click(view.getByTestId('botGroup.settings.joinRequests'));
  const ban = (await view.findByTestId(pill('ban'))) as HTMLButtonElement;
  return { ...view, ban };
}

const reenabled = (ban: HTMLButtonElement) => waitFor(() => expect(ban.disabled).toBe(false));

beforeEach(() => {
  h.confirm.mockReset();
  h.act.mockReset().mockImplementation(async action => action === 'list-join-requests'
    ? { result: { requests: [request], hasMore: false, nextBefore: null } } : {});
});
afterEach(cleanup);

it.each(['ban', 'reject', 'approve'])('gives the %s pill a 44 pt minimum height', async name => {
  const view = await openRequests();
  expect(Number(view.getByTestId(pill(name)).dataset.minHeight), pill(name)).toBeGreaterThanOrEqual(44);
});

it('asks before a ban and decides only after the manager confirms', async () => {
  const view = await openRequests();
  const answer = deferred<boolean>();
  h.confirm.mockReturnValue(answer.promise);
  fireEvent.click(view.ban);
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(h.confirm).toHaveBeenLastCalledWith({
    title: 'groupChat.groupSettings.joinRequestBanConfirmTitle(name=Lin)', message: 'groupChat.groupSettings.joinRequestBanConfirmMessage',
    cancelLabel: 'devices.common.cancel', confirmLabel: 'groupChat.groupSettings.joinRequestRejectAndBan', destructive: true,
  });
  expect(decisions()).toEqual([]);
  const gone = view.findByTestId('botGroup.joinRequests.empty');
  answer.resolve(true);
  await gone;
  expect(decisions()).toEqual([{ expectedRevision: 7, requestId: 'req-1', decision: 'reject_and_ban' }]);
  expect(view.queryByTestId(`botGroup.joinRequest.${request.id}`)).toBeNull();
});

it('opens one confirm for repeated presses and decides nothing when the manager cancels', async () => {
  const view = await openRequests();
  const answer = deferred<boolean>();
  h.confirm.mockReturnValue(answer.promise);
  fireEvent.click(view.ban);
  fireEvent.click(view.ban);
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(view.ban.disabled).toBe(true);
  expect(decisions()).toEqual([]);
  const settled = reenabled(view.ban);
  answer.resolve(false);
  await settled;
  expect(decisions()).toEqual([]);
  expect(view.getByTestId(`botGroup.joinRequest.${request.id}`)).not.toBeNull();
  const retried = reenabled(view.ban);
  fireEvent.click(view.ban);
  expect(h.confirm).toHaveBeenCalledTimes(2);
  await retried;
  expect(decisions()).toEqual([]);
});

it('sends no ban when the sheet closes while the confirm is open', async () => {
  const props = sheetProps();
  const view = render(<ChatGroupSettingsSheet visible {...props} />);
  fireEvent.click(view.getByTestId('botGroup.settings.joinRequests'));
  const ban = await view.findByTestId(pill('ban'));
  const answer = deferred<boolean>();
  h.confirm.mockReturnValue(answer.promise);
  fireEvent.click(ban);
  view.rerender(<ChatGroupSettingsSheet {...props} visible={false} />);
  expect(view.queryByTestId(`botGroup.joinRequest.${request.id}`)).toBeNull();
  await act(async () => { answer.resolve(true); });
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(decisions()).toEqual([]);
});

it.each(['reject', 'approve'])('keeps %s a single tap with no confirm', async name => {
  const view = await openRequests();
  fireEvent.click(view.getByTestId(pill(name)));
  expect(h.confirm).not.toHaveBeenCalled();
  expect(decisions()).toEqual([{ expectedRevision: 7, requestId: 'req-1', decision: name }]);
  expect(await view.findByTestId('botGroup.joinRequests.empty')).not.toBeNull();
});
