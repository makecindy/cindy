// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, RouterProvider, createMemoryRouter, useLocation } from 'react-router-dom';
import { transferableAbortController } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL } from '@cindy/device-link';
import { BOT_SETTINGS_ACTION_ID } from '../../../../shared/botRemoteSettings';
import en from '../../../i18n/locales/en/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import { ChatGroupSettings } from '../ChatGroupSettings';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';
import { BotGroupAssistantDeviceCard } from '../BotGroupAssistantDeviceCard';
import { readPinnedBotGroups, writePinnedBotGroups } from '../teammatesSectionPrefs';
import { BotSettingsDrawer } from '../BotSettingsDrawer';
import type { BotGroupMutationResult, BotGroupSummary } from '../../../../shared/botGroupChat';
const mocks = vi.hoisted(() => ({
  manage: vi.fn(),
  updateBotGroup: vi.fn(async (): Promise<BotGroupMutationResult> => ({ ok: true })),
  ownedBots: vi.fn(),
  groupBotSettingsList: vi.fn(async () => ({})),
  groupBotSettingsGet: vi.fn(async () => ({
    settings: {
      projectMode: 'follow' as const,
      projectDir: null,
      modelRoute: null as import('../../../../shared/groupBotSettings').GroupBotModelRouteOverride | null,
      systemPrompt: '',
      allowGuestMemory: false,
      whoCanAsk: 'all' as const,
      trustedMemberIds: [] as string[],
      guestPermission: 'chat' as const,
      idleGuestLimitEnabled: false,
      idleGuestLimitMax: 5,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null as string | null },
    effectiveProjectDir: null as string | null,
    availableProjects: [] as Array<{ path: string; name: string }>,
  })),
  groupBotSettingsSet: vi.fn(async ({ patch }: { patch: Record<string, unknown> }) => ({
    settings: {
      projectMode: 'follow' as const,
      projectDir: null,
      modelRoute: null,
      systemPrompt: '',
      allowGuestMemory: false,
      whoCanAsk: 'all' as const,
      trustedMemberIds: [] as string[],
      guestPermission: 'chat' as const,
      idleGuestLimitEnabled: false,
      idleGuestLimitMax: 5,
      ...patch,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null as string | null },
    effectiveProjectDir: null as string | null,
    availableProjects: [] as Array<{ path: string; name: string }>,
  })),
  groupBotSettingsResume: vi.fn(async () => ({
    settings: {
      projectMode: 'follow' as const,
      projectDir: null,
      modelRoute: null,
      systemPrompt: '',
      allowGuestMemory: false,
      whoCanAsk: 'all' as const,
      trustedMemberIds: [] as string[],
      guestPermission: 'chat' as const,
      idleGuestLimitEnabled: false,
      idleGuestLimitMax: 5,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null as string | null },
    effectiveProjectDir: null as string | null,
    availableProjects: [] as Array<{ path: string; name: string }>,
  })),
  refresh: vi.fn(),
  confirm: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  deviceList: null as Array<{ deviceId: string; name: string; online?: boolean; remoteControlEnabled?: boolean; isSelf?: boolean }> | null,
  remoteBots: [] as Array<{ id: string; deviceId: string; deviceName: string; name: string; avatar: string; avatarColor: string; description: string; preview: string; activityAt: number; sessionId: string | null; online: boolean; connectionKnown: boolean }>,
  cloudActors: [] as Array<{ id: string; externalId: string; homeDeviceId?: string | null; online?: boolean; name?: string }>,
  registeredDeviceIds: null as ReadonlySet<string> | null,
  directoryAuthoritative: false,
  lastModelSelectorProps: null as Record<string, unknown> | null,
  hostLocations: undefined as Array<{ agentDeviceId: string; name: string; favoriteSource?: { shareId: string; memberId: string; providerId: string; owner: { region: 'global' | 'cn' } } }> | undefined,
  remotePluginEngines: [] as Array<{ key: string; providerId: string; ghostId: string; harnessId: string; name: string; availability: { state: 'available' }; remoteUse: { supported: boolean; enabled: boolean; shareSupported: boolean }; models: Array<{ id: string; displayName: string }>; permissionModes: string[]; defaultPermissionMode: string }>,
  devicePluginEngines: new Map<string, Array<{ key: string; providerId: string; ghostId: string; harnessId: string; name: string; availability: { state: 'available' }; remoteUse: { supported: boolean; enabled: boolean; shareSupported: boolean }; models: Array<{ id: string; displayName: string }>; permissionModes: string[]; defaultPermissionMode: string }>>(),
  previewModelGroup: vi.fn(async (..._args: unknown[]) => null as unknown),
  ownerGeneration: 1,
  demotedBotIds: [] as string[],
}));
const profiles = vi.hoisted(() => ({
  list: [{ id: 'bot', name: 'Partner', status: 'active', sessions: [] as Array<{ id: string }>, capabilities: {}, skills: [] as string[] }],
}));
const broadcastHints: Record<string, string> = {
  'bots.groupChat.settings.allowMemberMentionAllHint': zhCN.bots.groupChat.settings.allowMemberMentionAllHint,
  'bots.groupChat.settings.allowMentionAllBotsHint': zhCN.bots.groupChat.settings.allowMentionAllBotsHint,
};
const translate = (key: string, options?: { name?: string }) =>
  typeof options?.name === 'string' ? `${key}:${options.name}` : broadcastHints[key] ?? key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: React.ComponentProps<typeof import('@/components/new-chat/ModelSelector').ModelSelector>) => {
    mocks.lastModelSelectorProps = props as unknown as Record<string, unknown>;
    const { modelId, deviceId, onModelChange, onUnifiedSelect, onProviderChange, pluginEngines, modelGroups } = props;
    return (
      <>
        <button type="button" onClick={() => onUnifiedSelect?.({
          engine: 'cc', providerId: 'remote-sub', modelId: 'remote-opus', fast: false,
          favoriteUid: null, agentDevice: { deviceId: 'linux', name: 'Linux' },
        })}>Select remote model</button>
        <button type="button" onClick={() => onUnifiedSelect?.({
          engine: 'codex', providerId: 'topic-source', modelId: 'custom-topic', fast: false,
          favoriteUid: null,
        })}>Select model without effort</button>
        <button type="button" onClick={() => onProviderChange?.('topic-source', 'custom-topic', undefined)}>Switch provider without effort</button>
        {pluginEngines && (
          <button type="button" onClick={() => pluginEngines.onSelect({
            providerId: 'acp-plugin:antigravity:agy',
            deviceId: 'share:agy',
            modelId: 'gemini-4-neon',
            effort: 'high',
          })}>Select plugin engine</button>
        )}
        {modelGroups && modelGroups.config.routes[0] && (
          <button type="button" onClick={() => modelGroups.onSelect({
            type: 'route',
            id: modelGroups.config.routes[0]!.id,
          })}>Select model group</button>
        )}
        <button type="button" data-device={deviceId} data-testid="mock-model-selector" onClick={() => onModelChange?.('gpt-5')}>
          {modelId || 'default-model'}
        </button>
      </>
    );
  },
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({ availableVendors: new Set(['cc', 'codex', 'pi']), loaded: true, loading: false }),
  useModelPickerAgents: () => ['claude-code', 'codex', 'pi'],
}));
vi.mock('@/hooks/useControlledModelLocations', () => ({
  useControlledModelLocations: () => mocks.hostLocations,
}));
vi.mock('@/hooks/usePluginEngines', () => ({
  findPluginEngine: (engines: readonly { providerId: string }[], providerId: string) =>
    engines.find((engine) => engine.providerId === providerId),
  requestPluginEnginesRefresh: vi.fn(),
  usePluginEngines: () => [],
  useRemotePluginEngines: () => ({ engines: mocks.remotePluginEngines, refresh: vi.fn() }),
  useDevicesPluginEngines: () => ({ catalogues: mocks.devicePluginEngines, read: vi.fn() }),
}));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({ config: { routes: [{ id: 'smart-1', name: 'Smart', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }] }] } }),
  previewModelGroup: (...args: unknown[]) => mocks.previewModelGroup(...args),
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({ devices: [], pluginEngineDevices: [], nameFor: () => null, isReceived: () => false }),
}));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({ t: translate }),
  BotPronounProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => mocks.remoteBots }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: ({ controlledDeviceId, leadAgentDeviceId }: { controlledDeviceId?: string | null; leadAgentDeviceId?: string | null }) => ({
    devices: [],
    leadAgentDeviceId: leadAgentDeviceId ?? null,
    ...(controlledDeviceId ? { catalogHostDeviceId: controlledDeviceId } : {}),
  }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.deviceList,
  useDeviceLinkDeviceListRequestState: () => ({ status: 'ready', error: null }),
  useDeviceLinkDeviceListAuthoritative: () => mocks.directoryAuthoritative,
  useDeviceLinkDeviceListSettled: () => true,
  useAccountRegisteredDeviceIds: () => mocks.directoryAuthoritative ? mocks.registeredDeviceIds : null,
}));
vi.mock('../RemoteBotSettings', () => ({ RemoteBotSettings: () => null }));
vi.mock('../RemoteTeammateSettings', () => ({
  RemoteTeammateSettings: ({ bot, initialPage }: { bot: { id: string; deviceId: string; name: string }; initialPage?: string }) => (
    <div data-testid="remote-bot-settings" data-bot-id={bot.id} data-device-id={bot.deviceId} data-initial-page={initialPage}>{bot.name}</div>
  ),
}));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({ enabled: mocks.cloudActors.length > 0, demotedBotIds: mocks.demotedBotIds, selfDeviceId: 'win-a', actors: mocks.cloudActors }) }));
vi.mock('../BotsHomeView', () => ({
  BotSettings: ({ bot, initialPage }: { bot: { id: string; name: string }; initialPage?: string }) => (
    <div data-testid="bot-settings" data-bot-id={bot.id} data-initial-page={initialPage}>{bot.name}</div>
  ),
}));
vi.mock('../ChatInviteDialog', () => ({ ChatInviteDialog: ({ groupId }: { groupId: string }) => <div data-testid="invite-link-dialog" data-group={groupId} /> }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: mocks.confirm }) }));
vi.mock('@/components/settings/ProfileEditDialog', () => ({ ProfileEditDialog: ({ open, avatarEditor }: {
  open: boolean; avatarEditor?: { hint: string; save(avatar: { type: 'reset' }): Promise<void> };
}) => open && avatarEditor ? <button onClick={() => void avatarEditor.save({ type: 'reset' })}>{avatarEditor.hint}</button> : null }));
vi.mock('../botStore', () => ({ useBotProfiles: () => profiles.list }));
vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ bot }: { bot: { avatar?: string; deviceId?: string } }) =>
    <span aria-hidden data-testid="bot-avatar" data-avatar={bot.avatar} data-device={bot.deviceId} />,
}));
vi.mock('../botGroupStore', () => ({ refreshBotGroups: mocks.refresh }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  subscribeDataOwnerGeneration: () => () => {},
  isDataOwnerPushCurrent: () => true,
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: mocks.ownerGeneration }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) => owner.generation === mocks.ownerGeneration,
}));
const key = (name: string) => `bots.groupChat.server.settings.${name}`;
const LEAVE = 'bots.groupChat.lifecycle.leave';
const row = (title: string) => screen.getByRole('button', { name: name => name.startsWith(title) });
const queryRow = (title: string) => screen.queryByRole('button', { name: name => name.startsWith(title) });
const field = (name: string) => screen.getByRole('textbox', { name: key(name) }) as HTMLInputElement;
const openMenu = (trigger: HTMLElement) => fireEvent.keyDown(trigger, { key: 'Enter' });

function renderAt(value: BotGroupSummary, page?: string) {
  const entry = `/bots/groups/${value.id}?groupSettings=1${page ? `&groupSettingsPage=${encodeURIComponent(page)}` : ''}`;
  const tree = (next: BotGroupSummary) => <MemoryRouter initialEntries={[entry]}><LocationProbe /><ChatGroupSettings key={next.id} group={next} /></MemoryRouter>;
  const view = render(tree(value));
  return { ...view, update: (next: BotGroupSummary) => view.rerender(tree(next)) };
}

it('explains how to select a folder that has not been added as a project', async () => {
  window.electronAPI.dialog = { ...window.electronAPI.dialog, showOpenDirectory: vi.fn().mockResolvedValue({ success: true, path: '/work/site' }) };
  mocks.updateBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'PROJECT_NOT_REGISTERED', message: '' });
  renderAt(group(true), 'manage');
  fireEvent.click(screen.getByRole('button', { name: key('ownFolder') }));
  expect(await screen.findByText('bots.groupChat.settings.projectDirNotRegistered')).toBeTruthy();
});

it.each(['stay', 'leave'] as const)('asks about trusting the selected folder again and only saves if the settings %s open', async (next) => {
  const { installRepositoryTrustPrompt } = await import('@/lib/repositoryTrust');
  let answer!: (trusted: boolean) => void;
  const confirmTrust = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
  const uninstall = installRepositoryTrustPrompt({ confirm: confirmTrust, reportFailure: vi.fn() });
  window.electronAPI.dialog = { ...window.electronAPI.dialog, showOpenDirectory: vi.fn().mockResolvedValue({ success: true, path: '/work/site' }) };
  window.electronAPI.worktreeRepositoryTrust = vi.fn(async () => ({ status: 'confirm' as const, repository: '/work/site' }));
  mocks.updateBotGroup.mockReset().mockResolvedValue({ ok: true });
  try {
    const view = renderAt({ ...group(true), projectDir: '/work/site' }, 'manage');
    openMenu(screen.getByTitle('/work/site'));
    fireEvent.click(await screen.findByText('bots.groupChat.settings.projectDirChange'));
    await waitFor(() => expect(confirmTrust).toHaveBeenCalledExactlyOnceWith('/work/site'));
    expect(mocks.updateBotGroup).not.toHaveBeenCalled();
    if (next === 'leave') view.unmount();
    await act(async () => answer(false));
    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(next === 'stay' ? 1 : 0);
  } finally {
    uninstall();
    delete window.electronAPI.worktreeRepositoryTrust;
  }
});

it('keeps saved fields until a newer snapshot arrives and retries the read without repeating the write', async () => {
  const initial = { ...group(true), topic: 'Old topic', description: 'Old description' };
  const view = renderAt(initial, 'edit');
  fireEvent.change(field('name'), { target: { value: 'Saved name' } });
  fireEvent.change(field('topic'), { target: { value: 'Saved topic' } });
  fireEvent.change(field('description'), { target: { value: 'Saved description' } });
  fireEvent.submit(field('name').closest('form')!);
  expect(await screen.findByText('Saved name')).toBeTruthy();
  expect([screen.getByText('Saved topic'), screen.getByText('Saved description')]).toHaveLength(2);
  expect(mocks.refresh).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: key('edit') }));
  expect([field('name').value, field('topic').value, field('description').value]).toEqual(['Saved name', 'Saved topic', 'Saved description']);
  expect(field('name').disabled).toBe(true);
  view.update({ ...initial });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2));
  expect(mocks.manage).toHaveBeenCalledOnce();
  view.update({ ...initial, name: 'Saved name', topic: 'Saved topic', description: 'Saved description', revision: 2 });
  fireEvent.click(await screen.findByRole('button', { name: key('edit') }));
  expect(field('name').disabled).toBe(false);
  fireEvent.change(field('topic'), { target: { value: 'Next draft' } });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledTimes(2));
  expect(mocks.manage.mock.calls[1]![0].action).toMatchObject({ name: 'Saved name', topic: 'Next draft', description: 'Saved description', expectedRevision: 2 });
});
it.each([false, true])('keeps fields paired with their revision when a remote update precedes the save response, edit again=%s', async editAgain => {
  let completeSave!: (result: { ok: true }) => void;
  mocks.manage.mockImplementationOnce(() => new Promise(resolve => { completeSave = resolve; }));
  const initial = { ...group(true), topic: 'Initial topic', description: 'Initial description', replyMode: 'all' as const, speakingMode: 'auto' as const };
  const view = renderAt(initial, 'edit');
  fireEvent.change(field('name'), { target: { value: 'My saved name' } });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
  const remote = { ...initial, revision: 3, name: 'Remote name', topic: 'Remote topic', description: 'Remote description', replyMode: 'mentioned' as const, speakingMode: 'sequential' as const };
  view.update(remote);
  expect(field('name').value).toBe('My saved name');
  await act(async () => { completeSave({ ok: true }); });
  expect(screen.getByText(remote.name)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: key('edit') }));
  expect([field('name').value, field('topic').value, field('description').value]).toEqual([remote.name, remote.topic, remote.description]);
  if (editAgain) fireEvent.change(field('name'), { target: { value: 'My next draft' } });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledTimes(2));
  expect(mocks.manage.mock.calls[1]![0].action).toEqual({ type: 'update', name: editAgain ? 'My next draft' : remote.name, topic: remote.topic, description: remote.description, responseMode: remote.replyMode, speakingMode: remote.speakingMode, expectedRevision: remote.revision });
});
it('uses the latest group revision when saving again after a successful save', async () => {
  const initial = { ...group(true), replyMode: 'mentioned' as const, speakingMode: 'sequential' as const };
  const view = renderAt(initial, 'edit');
  fireEvent.change(field('name'), { target: { value: 'Renamed' } });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
  view.update({ ...initial, name: 'Renamed', revision: 2 });
  fireEvent.click(await screen.findByRole('button', { name: key('edit') }));
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledTimes(2));
  expect(mocks.manage.mock.calls[1]![0].action.expectedRevision).toBe(2);
});
it.each([false, true])('preserves optimistic conflict detection after a remote refresh, pending draft=%s', async dirty => {
  const initial = { ...group(true), replyMode: 'all' as const, speakingMode: 'auto' as const };
  const view = renderAt(initial, 'edit');
  if (dirty) fireEvent.change(field('name'), { target: { value: 'My draft' } });
  view.update({ ...initial, name: 'Remote name', revision: 2 });
  expect(field('name').value).toBe(dirty ? 'My draft' : 'Remote name');
  if (dirty) mocks.manage.mockResolvedValue({ ok: false, errorCode: 'REVISION_CONFLICT' });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledOnce());
  expect(mocks.manage.mock.calls[0]![0].action).toMatchObject({ name: dirty ? 'My draft' : 'Remote name', expectedRevision: dirty ? 1 : 2 });
  if (dirty) {
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(field('name').value).toBe('My draft');
    fireEvent.submit(field('name').closest('form')!);
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledTimes(2));
    expect(mocks.manage.mock.calls[1]![0].action.expectedRevision).toBe(1);
  }
});
function group(owned = false): BotGroupSummary {
  return { id: 'room', name: 'Team', serverBacked: true, revision: 1, members: [
    { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, isOwned: true, name: 'My name', displayName: 'My name', role: 'member' },
    { actorId: 'bot', botId: 'bot', actorKind: 'bot', name: 'Partner', role: 'owner', isOwned: owned, guestAccess: 'chat', accessRevision: 1 },
  ] } as BotGroupSummary;
}

it.each([
  { role: 'owner', filled: false },
  { role: 'admin', filled: true },
  { role: 'member', filled: true },
  { role: 'member', filled: false },
] as const)('shows the available group info for a $role when filled=$filled', ({ role, filled }) => {
  const data = group();
  data.members[0] = { ...data.members[0]!, role };
  if (filled) {
    data.topic = 'Release topic';
    data.description = 'Release description';
  }
  renderAt(data);

  const title = screen.queryByRole('heading', { name: key('about') });
  const editable = role !== 'member';
  expect(!!title).toBe(editable || filled);
  expect(!!screen.queryByText(key('aboutEmpty'))).toBe(editable && !filled);
  if (filled) {
    expect(screen.getByText('Release topic')).toBeTruthy();
    expect(screen.getByText('Release description')).toBeTruthy();
  }

  const edit = screen.queryByRole('button', { name: key('edit') });
  expect(!!edit).toBe(editable);
  if (!edit) return;
  expect(edit.parentElement!.contains(title!)).toBe(true);
  fireEvent.click(edit);
  expect(field('name').value).toBe('Team');
  expect(field('topic').value).toBe(filled ? 'Release topic' : '');
  expect(field('description').value).toBe(filled ? 'Release description' : '');
});

it('appends original-name pinyin matches after existing matches and restores the roster on clear', () => {
  const data = group();
  const names = ['River', '俞', 'Mayu', 'Yuna', 'Yu', 'Yuri', 'Other', '山雨'];
  data.members = names.map((name, index) => ({
    ...data.members[0]!, botId: name, actorId: name, isSelf: index === 0,
    name,
    displayName: name === 'River' || name === 'Other' || name === '山雨' ? '周雨旎' : undefined,
    department: name === 'Other' ? 'Yunnan' : undefined,
  }));
  renderAt(data);
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  const rows = within(screen.getByTestId('chat-group-members'));
  const visibleNames = () => rows.getAllByText(text => names.includes(text)).map(node => node.textContent);
  fireEvent.change(field('searchMembers'), { target: { value: 'YU' } });
  expect(visibleNames()).toEqual(['Yu', 'Yuna', 'Yuri', 'Mayu', '俞', '山雨', 'Other', 'River']);
  fireEvent.change(field('searchMembers'), { target: { value: '' } });
  expect(visibleNames()).toEqual(names);
});

it('orders group members by role and AI identity in the Members tab and keeps that order on search clear', () => {
  const data = group();
  data.members = [
    { actorId: 'h1', botId: 'h1', actorKind: 'human', name: 'Timon', role: 'member', avatar: '', avatarColor: '', status: 'active' },
    { actorId: 'other-bot', botId: 'other-bot', actorKind: 'bot', name: 'ss5 (whoissp)', isOwned: false, role: 'member', avatar: '', avatarColor: '', status: 'active' },
    { actorId: 'admin', botId: 'admin', actorKind: 'human', name: 'Bryan', role: 'admin', isSelf: true, avatar: '', avatarColor: '', status: 'active' },
    { actorId: 'my-bot', botId: 'my-bot', actorKind: 'bot', name: '小满', isOwned: true, role: 'member', avatar: '', avatarColor: '', status: 'active' },
    { actorId: 'cindy', botId: 'cindy', actorKind: 'bot', assistant: true, name: 'Cindy', isOwned: false, role: 'member', avatar: '', avatarColor: '', status: 'active' },
    { actorId: 'owner', botId: 'owner', actorKind: 'human', name: 'Chris', role: 'owner', avatar: '', avatarColor: '', status: 'active' },
    { actorId: 'h2', botId: 'h2', actorKind: 'human', name: 'BigOrange', role: 'member', avatar: '', avatarColor: '', status: 'active' },
  ];
  const expected = ['Chris', 'Bryan', 'Cindy', '小满', 'ss5 (whoissp)', 'Timon', 'BigOrange'];
  renderAt(data);
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  const rows = within(screen.getByTestId('chat-group-members'));
  const visibleNames = () => rows.getAllByText(text => expected.includes(text)).map(node => node.textContent);
  expect(visibleNames()).toEqual(expected);
  fireEvent.change(field('searchMembers'), { target: { value: 'c' } });
  expect(visibleNames()).toEqual(['Chris', 'Cindy']);
  fireEvent.change(field('searchMembers'), { target: { value: '' } });
  expect(visibleNames()).toEqual(expected);
});

it.each(['owner', 'admin'] as const)('lets a %s move bot replies to threads and restore without changing who replies', async role => {
  const initial = { ...group(), supportsBotReplyInThread: true,
    members: group().members.map(member => member.actorId === 'me' ? { ...member, role } : member) };
  const view = renderAt(initial, 'manage');
  const toggle = () => screen.getByTestId('bot-group-reply-in-thread');
  for (const [revision, botReplyInThread] of [[1, true], [2, false]] as const) {
    expect(toggle().getAttribute('aria-checked')).toBe(String(!botReplyInThread));
    fireEvent.click(toggle());
    await waitFor(() => expect(mocks.manage).toHaveBeenLastCalledWith({ groupId: 'room', action: {
      type: 'update', name: initial.name, topic: '', description: '', expectedRevision: revision, botReplyInThread,
    } }));
    view.update({ ...initial, revision: revision + 1, botReplyInThread });
  }
  view.update({ ...initial, chatMode: 'topic' });
  expect(screen.queryByTestId('bot-group-reply-in-thread')).toBeNull();
  view.update({ ...initial, supportsBotReplyInThread: false });
  expect(screen.queryByTestId('bot-group-reply-in-thread')).toBeNull();
});

it.each(['owner', 'admin'] as const)('lets a %s change member invitations without changing other group rules', async role => {
  const initial = { ...group(), supportsMemberInvites: true, allowMemberInvites: false,
    members: group().members.map(member => member.actorId === 'me' ? { ...member, role } : member) };
  const view = renderAt(initial, 'manage');
  fireEvent.click(screen.getByRole('switch', { name: 'bots.groupChat.settings.allowMemberInvites' }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: {
    type: 'update', name: initial.name, topic: '', description: '', expectedRevision: 1, allowMemberInvites: true,
  } }));
  view.update({ ...initial, revision: 2, allowMemberInvites: true });
  expect(screen.getByRole('switch', { name: 'bots.groupChat.settings.allowMemberInvites' }).getAttribute('aria-checked')).toBe('true');
});

it('shows a group switch change at once and takes it back when the save is refused', async () => {
  let finish!: (value: { ok: false; errorCode: string }) => void;
  mocks.manage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const initial = { ...group(), supportsMemberInvites: true, allowMemberInvites: false,
    members: group().members.map(member => member.actorId === 'me' ? { ...member, role: 'owner' as const } : member) };
  renderAt(initial, 'manage');
  const toggle = () => screen.getByRole('switch', { name: 'bots.groupChat.settings.allowMemberInvites' });
  fireEvent.click(toggle());
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  await act(async () => finish({ ok: false, errorCode: 'FORBIDDEN' }));
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('bots.groupChat.server.notAllowed')).toBeTruthy();
});

it('shows a role change at once and keeps the server role after a refusal', async () => {
  let finish!: (value: { ok: boolean; errorCode?: string }) => void;
  mocks.manage.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const value = group(true);
  value.members[0]!.role = 'owner';
  value.members.push({ ...value.members[0]!, actorId: 'peer', botId: 'peer', name: 'Peer', isSelf: false, isOwned: false, role: 'member', actorKind: 'human' });
  renderAt(value);
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  const promote = async () => {
    openMenu(screen.getByRole('button', { name: 'Peer' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: key('makeAdmin') }));
  };
  await promote();
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'member', actorId: 'peer', action: 'role', role: 'admin' } }));
  expect(screen.getAllByText(new RegExp(key('admin'))).length).toBeGreaterThan(0);
  await act(async () => finish({ ok: false, errorCode: 'FORBIDDEN' }));
  expect(screen.queryAllByText(new RegExp(key('admin')))).toHaveLength(0);
});

it('hides member invitation controls from ordinary members and on older servers', () => {
  const view = renderAt({ ...group(), supportsMemberInvites: true }, 'manage');
  expect(screen.queryByRole('switch', { name: 'bots.groupChat.settings.allowMemberInvites' })).toBeNull();
  view.update({ ...group(true), supportsMemberInvites: false });
  expect(screen.queryByRole('switch', { name: 'bots.groupChat.settings.allowMemberInvites' })).toBeNull();
});

it('shows owners who @everyone reaches and how to mention all buddies separately', () => {
  renderAt({ ...group(), supportsMemberMentionAll: true, allowMemberMentionAll: true,
    supportsMentionAudiences: true, allowMentionAllBots: true,
    members: group().members.map(member => ({ ...member, role: member.isSelf ? 'owner' : 'member' })),
  }, 'manage');
  const { all, allBots } = zhCN.bots.groupChat.mention;
  expect(screen.getByText(new RegExp(`@${all} 只提醒人类成员`))).toBeTruthy();
  expect(screen.getByText(new RegExp(`开启后，可在输入框的 @ 菜单中单独选择「${allBots}」`))).toBeTruthy();
});

it.each(['owner', 'admin'] as const)('lets a %s toggle member @everyone permission from default off', async role => {
  const initial = { ...group(), supportsMemberMentionAll: true, allowMemberMentionAll: false,
    members: group().members.map(member => member.actorId === 'me' ? { ...member, role } : member) };
  const view = renderAt(initial, 'manage');
  const toggle = screen.getByRole('switch', { name: 'bots.groupChat.settings.allowMemberMentionAll' });
  const section = toggle.closest('section');
  expect(section?.textContent).toContain(key('memberPermissions'));
  expect(section?.textContent).not.toContain(key('replies'));
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: {
    type: 'update', name: initial.name, topic: '', description: '', expectedRevision: 1, allowMemberMentionAll: true,
  } }));
  view.update({ ...initial, revision: 2, allowMemberMentionAll: true });
  expect(screen.getByRole('switch', { name: 'bots.groupChat.settings.allowMemberMentionAll' }).getAttribute('aria-checked')).toBe('true');
});

it('hides @everyone permission toggle from ordinary members and on older servers', () => {
  const view = renderAt({ ...group(), supportsMemberMentionAll: true, allowMemberMentionAll: true }, 'manage');
  expect(screen.queryByRole('switch', { name: 'bots.groupChat.settings.allowMemberMentionAll' })).toBeNull();
  view.update({ ...group(true), supportsMemberMentionAll: false });
  expect(screen.queryByRole('switch', { name: 'bots.groupChat.settings.allowMemberMentionAll' })).toBeNull();
});
function activeProfile(id: string, name: string, status = 'active') {
  return { id, name, status, sessions: [] as Array<{ id: string }>, capabilities: {}, skills: [] as string[] };
}
it('lets an ordinary member move their group Cindy to a named computer', async () => {
  const initial = { ...group(), assistantDeviceId: 'mac', assistantComputers: [{ id: 'mac', name: 'Studio' }, { id: 'win', name: 'Windows' }] };
  const { rerender } = render(<MemoryRouter><ChatGroupSettings group={initial} /></MemoryRouter>);
  const picker = () => screen.getByRole('combobox', { name: key('assistantComputer') });
  expect(picker().textContent).toContain('Studio');
  expect(picker().parentElement?.classList.contains('flex-wrap')).toBe(false);
  fireEvent.click(picker());
  fireEvent.click(screen.getByRole('option', { name: 'Windows' }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'assistantDevice', deviceId: 'win' } }));
  rerender(<MemoryRouter><ChatGroupSettings group={{ ...initial, assistantDeviceId: 'win' }} /></MemoryRouter>);
  expect(picker().textContent).toContain('Windows');
});

it('resolves directory names, filters retired devices, orders self/online first, and badges this computer in card and settings', async () => {
  mocks.deviceList = [
    { deviceId: 'offline-win', name: 'Office PC', online: false, isSelf: false },
    { deviceId: 'online-mbp', name: 'Travel Mac', online: true, isSelf: false },
    { deviceId: 'self-mac', name: 'Dash Studio', online: true, isSelf: true },
  ];
  mocks.registeredDeviceIds = new Set(['offline-win', 'online-mbp', 'self-mac']);
  mocks.directoryAuthoritative = true;
  const waitingGroup: BotGroupSummary = {
    ...group(),
    assistantDeviceId: null,
    assistantSelfDeviceId: 'self-mac',
    assistantComputers: [
      { id: 'old-vm', name: 'VM-0-26-ubuntu' },
      { id: 'offline-win', name: 'WIN-RAW.local' },
      { id: 'online-mbp', name: 'Dashs-MacBook-Pro.local' },
      { id: 'self-mac', name: 'DashdeMac-Studio.local' },
    ],
    assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }],
  };
  try {
    const cardView = render(<BotGroupAssistantDeviceCard group={waitingGroup} />);
    const cardPicker = within(cardView.container).getByRole('combobox', { name: key('assistantComputer') });
    expect(cardPicker.textContent).toContain('Dash Studio');
    expect(cardPicker.textContent).toContain(key('thisComputer'));
    fireEvent.click(cardPicker);
    const cardOptions = screen.getAllByRole('option').map(el => el.textContent ?? '');
    expect(cardOptions).toEqual([
      `Dash Studio${key('thisComputer')}`,
      'Travel Mac',
      'Office PC',
    ]);
    cardView.unmount();

    render(<MemoryRouter><ChatGroupSettings group={{ ...waitingGroup, assistantDeviceId: 'self-mac' }} /></MemoryRouter>);
    const settingsPicker = screen.getByRole('combobox', { name: key('assistantComputer') });
    expect(settingsPicker.textContent).toContain('Dash Studio');
    expect(settingsPicker.textContent).toContain(key('thisComputer'));
    fireEvent.click(settingsPicker);
    const settingsOptions = screen.getAllByRole('option').map(el => el.textContent ?? '');
    expect(settingsOptions).toEqual([
      `Dash Studio${key('thisComputer')}`,
      'Travel Mac',
      'Office PC',
    ]);
  } finally {
    mocks.deviceList = null;
    mocks.registeredDeviceIds = null;
    mocks.directoryAuthoritative = false;
  }
});

it('keeps a newly available computer selectable when the current directory is partial', () => {
  mocks.deviceList = [{ deviceId: 'self', name: 'Studio', isSelf: true }];
  mocks.registeredDeviceIds = new Set(['self']);
  try {
    render(<BotGroupAssistantDeviceCard group={{
      ...group(),
      assistantDeviceId: null,
      assistantComputers: [{ id: 'self', name: 'Studio' }, { id: 'new', name: 'New Mac' }],
      assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }],
    }} />);
    fireEvent.click(screen.getByRole('combobox', { name: key('assistantComputer') }));
    expect(screen.getByRole('option', { name: 'New Mac' })).toBeTruthy();
  } finally {
    mocks.deviceList = null;
    mocks.registeredDeviceIds = null;
  }
});

it('lets an ordinary member choose notifications and follows the confirmed cross-device value', async () => {
  const initial = { ...group(), supportsNotificationSettings: true, notificationMode: 'all' as const };
  const { rerender } = render(<MemoryRouter><ChatGroupSettings group={initial} /></MemoryRouter>);
  const label = key('notifications.title');
  const trigger = screen.getByRole('combobox', { name: label });
  expect(trigger.classList.contains('min-w-[108px]')).toBe(true);
  fireEvent.click(trigger);
  const menu = screen.getByRole('listbox');
  expect(menu.classList.contains('w-max')).toBe(true);
  expect(menu.classList.contains('min-w-[max(var(--radix-select-trigger-width),9rem)]')).toBe(true);
  expect(menu.classList.contains('w-[var(--radix-select-trigger-width)]')).toBe(false);
  fireEvent.click(screen.getByRole('option', { name: key('notifications.mentions') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'notifications', mode: 'mentions' } }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
  rerender(<MemoryRouter><ChatGroupSettings group={{ ...initial, notificationMode: 'mentions' }} /></MemoryRouter>);
  expect(screen.getByRole('combobox', { name: label }).textContent).toContain(key('notifications.mentions'));
});
it('saves the currently displayed inherited mode as an explicit preference', async () => {
  const initial = { ...group(), supportsNotificationSettings: true, notificationMode: 'mentions' as const, notificationModeInherited: true };
  const view = renderAt(initial);
  const control = screen.getByRole('combobox', { name: key('notifications.title') });
  expect(control.textContent).toContain(key('notifications.mentions'));
  openMenu(control);
  fireEvent.keyDown(screen.getByRole('option', { name: key('notifications.mentions') }), { key: 'Enter' });
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'notifications', mode: 'mentions' } }));
  await waitFor(() => expect(control.hasAttribute('disabled')).toBe(false));
  view.update({ ...initial, notificationModeInherited: false });
  openMenu(control);
  fireEvent.keyDown(screen.getByRole('option', { name: key('notifications.mentions') }), { key: 'Enter' });
  expect(mocks.manage).toHaveBeenCalledTimes(1);
});
it('shows the chosen notification value while saving and returns to the confirmed one after rejection', async () => {
  let finish!: (value: { ok: false; errorCode: string }) => void;
  mocks.manage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<MemoryRouter><ChatGroupSettings group={{ ...group(), supportsNotificationSettings: true, notificationMode: 'all' }} /></MemoryRouter>);
  const control = screen.getByRole('combobox', { name: key('notifications.title') }) as HTMLButtonElement;
  fireEvent.click(control);
  fireEvent.click(screen.getByRole('option', { name: key('notifications.none') }));
  expect(control.disabled).toBe(true);
  expect(control.textContent).toContain(key('notifications.none'));
  await act(async () => finish({ ok: false, errorCode: 'REQUEST_FAILED' }));
  expect(control.disabled).toBe(false);
  expect(control.textContent).toContain(key('notifications.all'));
  expect(screen.getByRole('alert').textContent).toBe(key('notifications.saveFailed'));
});
it('hides the notification control on older servers', async () => {
  await act(async () => { render(<MemoryRouter><ChatGroupSettings group={group()} /></MemoryRouter>); });
  expect(screen.queryByRole('combobox', { name: key('notifications.title') })).toBeNull();
});
it('clears an uncertain save error when server readback confirms the choice', async () => {
  mocks.manage.mockRejectedValueOnce(new Error('Lost acknowledgement'));
  const initial = { ...group(), supportsNotificationSettings: true, notificationMode: 'all' as const };
  const { rerender } = render(<MemoryRouter><ChatGroupSettings group={initial} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('combobox', { name: key('notifications.title') }));
  fireEvent.click(screen.getByRole('option', { name: key('notifications.mentions') }));
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  rerender(<MemoryRouter><ChatGroupSettings group={{ ...initial, notificationMode: 'mentions' }} /></MemoryRouter>);
  expect(screen.queryByRole('alert')).toBeNull();
});
beforeEach(() => {
  const nativeAbortController = transferableAbortController();
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
  profiles.list = [activeProfile('bot', 'Partner')];
  vi.clearAllMocks(); mocks.manage.mockResolvedValue({ ok: true }); mocks.ownedBots.mockResolvedValue({ ok: true, bots: [] });
  mocks.confirm.mockResolvedValue(true);
  mocks.ownerGeneration = 1;
  mocks.demotedBotIds = [];
  mocks.deviceList = null;
  mocks.remoteBots = [];
  mocks.cloudActors = [];
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        chatServer: mocks,
        updateBotGroup: mocks.updateBotGroup,
        groupBotSettingsList: mocks.groupBotSettingsList,
        groupBotSettingsGet: mocks.groupBotSettingsGet,
        groupBotSettingsSet: mocks.groupBotSettingsSet,
        groupBotSettingsResumeGuests: mocks.groupBotSettingsResume,
      },
    },
  });
});
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}
function renderGroupEntry(groupValue: BotGroupSummary, page: string) {
  return render(<RouterProvider router={createMemoryRouter([
    { path: '/bots/groups/:groupId', element: <><div data-testid="group-chat" /><LocationProbe /><ChatGroupSettings group={groupValue} /><BotSettingsDrawer /></> },
    { path: '/bots/list', element: <LocationProbe /> },
    { path: '/bots/:botId', element: <><LocationProbe /><BotSettingsDrawer /></> },
    { path: '*', element: <LocationProbe /> },
  ], { initialEntries: [`/bots/groups/room?groupSettings=1&groupSettingsPage=${encodeURIComponent(page)}`] })} />);
}

it('offers sole owner direct leave-and-dissolve and removes pinned group on archive', async () => {
  expect(writePinnedBotGroups('owner', { room: 10, other: 20 })).toBe(true);
  const alone = { ...group(), supportsDissolve: true };
  alone.members = [{ ...alone.members[0]!, role: 'owner' }];
  const view = renderAt(alone);
  expect(screen.queryByRole('button', { name: LEAVE })).toBeNull();
  expect(screen.queryByText(key('leaveBlocked'))).toBeNull();
  expect(row('bots.groupChat.lifecycle.leaveAndDissolve')).toBeTruthy();
  fireEvent.click(row(key('manage')));
  fireEvent.click(row(key('archive')));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room',
    action: { type: 'archive', archived: true, expectedRevision: 1 },
  }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
    description: key('archiveHint'), confirmText: key('archive'),
  }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(readPinnedBotGroups('owner')).toEqual({ other: 20 });

  view.unmount();
  renderAt({ ...alone, archived: true }, 'manage');
  fireEvent.click(row(key('unarchive')));
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2));
  expect(readPinnedBotGroups('owner')).toEqual({ other: 20 });
  writePinnedBotGroups('owner', {});
});

it('keeps a sole archived owner in the group and offers restoring its history', async () => {
  const alone = group();
  alone.archived = true;
  alone.members = [{ ...alone.members[0]!, role: 'owner' }];
  renderAt(alone, 'manage');
  expect(queryRow(LEAVE)).toBeNull();
  expect(screen.queryByText(key('soleOwnerHint'))).toBeNull();
  fireEvent.click(row(key('unarchive')));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room',
    action: { type: 'archive', archived: false, expectedRevision: 1 },
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('edits only this member avatar and hides editing on older servers', async () => {
  const view = renderAt(group(), 'profile');
  expect(screen.queryByRole('button', { name: key('editProfile') })).toBeNull();
  expect(screen.queryByRole('button', { name: key('groupAvatar') })).toBeNull();
  view.update({ ...group(), supportsMemberAvatar: true });
  fireEvent.click(screen.getByRole('button', { name: key('groupAvatar') }));
  fireEvent.click(screen.getByRole('button', { name: key('groupAvatarHint') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({
    groupId: 'room', action: { type: 'avatar', actorId: 'me', avatar: { type: 'reset' } },
  }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
});
it('lets owners and admins change the group picture on servers that support it', async () => {
  const admin = (value: BotGroupSummary): BotGroupSummary => ({ ...value, members: value.members.map(member => member.isSelf ? { ...member, role: 'admin' } : member) });
  const view = renderAt({ ...group(), supportsGroupAvatar: true });
  expect(screen.queryByRole('button', { name: key('changeGroupPicture') })).toBeNull();
  view.update(admin(group()));
  expect(screen.queryByRole('button', { name: key('changeGroupPicture') })).toBeNull();
  view.update({ ...admin(group()), supportsGroupAvatar: true, archived: true });
  expect(screen.queryByRole('button', { name: key('changeGroupPicture') })).toBeNull();
  view.update({ ...admin(group()), supportsGroupAvatar: true, avatarUrl: 'https://example.com/group.png' });
  fireEvent.click(screen.getByRole('button', { name: key('changeGroupPicture') }));
  fireEvent.click(screen.getByRole('button', { name: key('groupPictureHint') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'groupAvatar', avatar: { type: 'reset' } } }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
});
it('lets a member change their own nickname while group management and another owner’s grant stay out of reach', async () => {
  renderAt(group(), 'edit');
  expect(screen.queryByRole('textbox', { name: key('name') })).toBeNull();
  await waitFor(() => expect(screen.getByTestId('location').textContent).not.toContain('groupSettingsPage'));
  expect(queryRow(key('manage'))).toBeNull();
  expect(queryRow('Partner')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  expect(screen.queryByRole('button', { name: 'Partner' })).toBeNull();
  expect(screen.getByText(`${key('teammateTag')} · ${key('accessChat')}`)).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: key('tabSettings') }));
  fireEvent.click(row('My name'));
  fireEvent.change(field('nickname'), { target: { value: 'Group name' } });
  fireEvent.click(screen.getByRole('button', { name: key('save') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'nickname', actorId: 'me', nickname: 'Group name' } }));
  await waitFor(() => expect(screen.getByTestId('location').textContent).not.toContain('groupSettingsPage'));
});
it('lets an ordinary member withdraw their own companion, keeping failed removal retryable', async () => {
  const value = group(true); value.members[1]!.role = 'member';
  value.round = { status: 'running', speakers: [{ botId: 'bot', sessionId: 'lane', activity: 'reply' }], canContinue: false };
  renderAt(value, 'companion:bot');
  mocks.confirm.mockResolvedValueOnce(false);
  fireEvent.click(row(key('removeOwn')));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
  expect(mocks.manage).not.toHaveBeenCalled();
  mocks.manage.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_FAILED' });
  fireEvent.click(row(key('removeOwn')));
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(screen.getByTestId('location').textContent).toContain('companion');
  expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ confirmText: key('stopAndRemove'),
    description: `${key('removeOwnHint')}:Partner\n\n${key('removeOwnActiveHint')}` }));
  fireEvent.click(row(key('removeOwn')));
  await waitFor(() => expect(screen.getByTestId('location').textContent).not.toContain('groupSettingsPage'));
  expect(mocks.manage).toHaveBeenLastCalledWith({ groupId: 'room', action: { type: 'member', actorId: 'bot', action: 'remove' } });
});

it('lets a companion owner manage a group owned by their companion', async () => {
  const view = renderAt(group(true), 'companion:bot');
  expect(await screen.findByTestId('chat-group-bot-controls')).toBeTruthy();
  const radios = screen.getAllByRole('radio') as HTMLButtonElement[];
  expect(radios.length).toBe(6);
  expect(radios.every(radio => !radio.disabled)).toBe(true);
  expect(row(`${key('capabilitiesRow')}:Partner`)).toBeTruthy();
  view.unmount();
  renderAt(group(true));
  expect(row(key('manage'))).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  openMenu(screen.getByRole('button', { name: 'My name' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: key('transfer') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'transfer', actorId: 'me' } }));
});
it('offers ownership transfer only to human members', async () => {
  const value = group(true);
  value.members[0]!.role = 'owner';
  value.members[1]!.role = 'member';
  value.members.push({ ...value.members[0]!, actorId: 'peer', botId: 'peer', name: 'Peer', isSelf: false, isOwned: false, role: 'member' });
  renderAt(value);
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  openMenu(screen.getByRole('button', { name: 'Partner' }));
  expect(await screen.findByRole('menuitem', { name: key('makeAdmin') })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: key('transfer') })).toBeNull();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  openMenu(screen.getByRole('button', { name: 'Peer' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: key('transfer') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'transfer', actorId: 'peer' } }));
});
it('labels reply and speaking modes with the same words as the local group settings', () => {
  renderAt({ ...group(true), replyMode: 'all', speakingMode: 'auto' }, 'manage');
  expect(screen.getByRole('combobox', { name: 'bots.groupChat.settings.replyMode' }).textContent).toContain('bots.groupChat.settings.replyModeAll');
  expect(screen.getByRole('combobox', { name: 'bots.groupChat.settings.speakingMode' }).textContent).toContain('bots.groupChat.settings.speakingModeAuto');
  expect(screen.queryByText(key('replyMode'))).toBeNull();
});

it('keeps reply mode and 分工 settings for single-speaker groups and saves mention-only replies', async () => {
  renderAt({ ...group(true), singleSpeaker: true, replyMode: 'all', speakingMode: 'auto', topic: 'Topic' }, 'manage');
  expect(screen.queryByRole('combobox', { name: 'bots.groupChat.settings.speakingMode' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'bots.groupChat.organizer' })).toBeNull();
  expect(screen.getByText(key('projectFolder'))).toBeTruthy();
  fireEvent.click(screen.getByRole('combobox', { name: 'bots.groupChat.settings.replyMode' }));
  fireEvent.click(screen.getByRole('option', { name: 'bots.groupChat.settings.replyModeMentioned' }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: {
    type: 'update', name: 'Team', topic: 'Topic', description: '', responseMode: 'mentioned', speakingMode: 'auto', expectedRevision: 1,
  } }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(screen.getByRole('combobox', { name: 'bots.groupChat.settings.replyMode' }).textContent).toContain('bots.groupChat.settings.replyModeMentioned');
});

it('saves the group repository from the project section', async () => {
  renderAt({ ...group(true), supportsGroupProject: true, project: null }, 'manage');
  const input = screen.getByRole('textbox', { name: key('githubRepo') });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: 'https://github.com/makecindy/cindy.git' } });
  fireEvent.blur(input);
  await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'room', repository: 'makecindy/cindy' }));
  for (const value of ['not a repo', 'https://gitlab.example.com/platform/cindy']) {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
  }
  expect(mocks.updateBotGroup).toHaveBeenCalledOnce();
});

it('saves a GitLab or CNB repository link where the server keeps any git host', async () => {
  renderAt({ ...group(true), supportsGroupProject: true, supportsGroupProjectGit: true, project: null }, 'manage');
  const input = screen.getByRole('textbox', { name: key('repository') });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: 'https://gitlab.example.com/platform/cindy.git' } });
  fireEvent.blur(input);
  await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'room', repository: 'gitlab.example.com/platform/cindy' }));
  expect((input as HTMLInputElement).value).toBe('gitlab.example.com/platform/cindy');
});

describe('group repository draft', () => {
  const withRepository = (repo: string | null): BotGroupSummary => ({
    ...group(true),
    supportsGroupProject: true,
    project: repo === null ? null : { kind: 'github', repo },
  });

  it.each([
    { initial: null, update: undefined, description: 'leaving it untouched' },
    { initial: 'example/original', update: 'example/draft', description: 'editing and reverting it' },
  ])('follows the new repository without saving when $description', async ({ initial, update }) => {
    const view = renderAt(withRepository(initial), 'manage');
    const repository = field('githubRepo');
    fireEvent.focus(repository);
    if (update !== undefined) {
      fireEvent.change(repository, { target: { value: update } });
      fireEvent.change(repository, { target: { value: initial } });
    }
    view.update({ ...withRepository('example/current'), revision: 2 });
    await act(async () => { fireEvent.blur(repository); });
    expect({ value: repository.value, writes: mocks.updateBotGroup.mock.calls }).toEqual({
      value: 'example/current', writes: [],
    });
  });

  it.each([
    { value: '', expected: null, refreshFirst: false },
    { value: '', expected: null, refreshFirst: true },
    { value: 'https://github.com/example/draft.git', expected: 'example/draft', refreshFirst: false },
    { value: 'https://github.com/example/draft.git', expected: 'example/draft', refreshFirst: true },
  ])('saves an explicit repository update to $expected (refresh first: $refreshFirst)', async ({ value, expected, refreshFirst }) => {
    const view = renderAt(withRepository('example/original'), 'manage');
    const repository = field('githubRepo');
    const incoming = { ...withRepository('example/current'), revision: 2 };
    fireEvent.focus(repository);
    if (refreshFirst) view.update(incoming);
    fireEvent.change(repository, { target: { value } });
    if (!refreshFirst) view.update(incoming);
    expect(repository.value).toBe(value);
    await act(async () => { fireEvent.blur(repository); });
    expect(mocks.updateBotGroup.mock.calls).toEqual([[{ groupId: 'room', repository: expected }]]);
  });

  it('keeps an invalid draft after a refresh and saves the corrected repository', async () => {
    const view = renderAt(withRepository('example/original'), 'manage');
    const repository = field('githubRepo');
    fireEvent.focus(repository);
    fireEvent.change(repository, { target: { value: 'not a repo' } });
    view.update({ ...withRepository('example/current'), revision: 2 });
    await act(async () => { fireEvent.blur(repository); });
    expect(mocks.updateBotGroup).not.toHaveBeenCalled();
    expect(repository.value).toBe('not a repo');
    expect(repository.getAttribute('aria-invalid')).toBe('true');

    fireEvent.focus(repository);
    fireEvent.change(repository, { target: { value: 'example/corrected' } });
    await act(async () => { fireEvent.blur(repository); });
    expect(repository.getAttribute('aria-invalid')).toBeNull();
    expect(mocks.updateBotGroup.mock.calls).toEqual([[{ groupId: 'room', repository: 'example/corrected' }]]);
  });

  it('does not save an old repository draft into the next group', async () => {
    const view = renderAt(withRepository('example/original'), 'manage');
    const oldRepository = field('githubRepo');
    fireEvent.focus(oldRepository);
    fireEvent.change(oldRepository, { target: { value: 'example/draft' } });
    view.update({ ...withRepository('example/second'), id: 'second' });
    const newRepository = field('githubRepo');
    expect(oldRepository.isConnected).toBe(false);
    fireEvent.focus(newRepository);
    await act(async () => { fireEvent.blur(newRepository); });
    expect(newRepository.value).toBe('example/second');
    expect(mocks.updateBotGroup).not.toHaveBeenCalled();

    fireEvent.focus(newRepository);
    fireEvent.change(newRepository, { target: { value: 'example/second-edit' } });
    await act(async () => { fireEvent.blur(newRepository); });
    expect(mocks.updateBotGroup.mock.calls).toEqual([[{ groupId: 'second', repository: 'example/second-edit' }]]);
  });

  it('shows the existing save failure and retries the retained value on a later blur', async () => {
    mocks.updateBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'PROJECT_NOT_REGISTERED', message: '' });
    renderAt(withRepository('example/original'), 'manage');
    const repository = field('githubRepo');
    act(() => { repository.focus(); });
    fireEvent.change(repository, { target: { value: 'https://github.com/example/draft.git' } });
    fireEvent.keyDown(repository, { key: 'Enter' });
    expect(await screen.findByText(key('githubRepoSaveFailed'))).toBeTruthy();
    expect(repository.value).toBe('example/draft');
    expect(repository.disabled).toBe(false);
    const request = { groupId: 'room', repository: 'example/draft' };
    expect(mocks.updateBotGroup.mock.calls).toEqual([[request]]);
    expect(mocks.refresh).not.toHaveBeenCalled();

    act(() => { repository.focus(); });
    await act(async () => { repository.blur(); });
    expect(mocks.updateBotGroup.mock.calls).toEqual([[request], [request]]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(key('githubRepoSaveFailed'))).toBeNull();
  });
});

const SHARED = 'bots.groupChat.settings.';
const sectionOf = (element: HTMLElement) => element.closest('section')!.querySelector('h2, h3')!.textContent;
it.each([
  ['an older server', undefined, `${SHARED}replyModeAll`, `${SHARED}replyModeNote`],
  ['the group Cindy on', true, key('replyModeAssistant'), key('replyModeAssistantNote')],
  ['the group Cindy off', false, `${SHARED}replyModeAll`, `${SHARED}replyModeNote`],
] as const)('describes who answers unaddressed messages on %s', async (_case, enabled, allLabel, replyHint) => {
  const cindy = { actorId: 'cindy', botId: 'cindy', actorKind: 'bot' as const, assistant: true, name: 'Cindy', avatar: '', avatarColor: 'violet', status: 'active' as const, role: 'member' as const };
  const members = group(true).members.map(member => ({ ...member, status: 'active' as const }));
  renderAt({ ...group(true), singleSpeaker: true, supportsGroupProject: true, project: { kind: 'github', repo: 'makecindy/cindy' },
    replyMode: 'all', autoContinue: false, organizerBotId: 'bot',
    members: enabled === undefined ? members : [...members, cindy], ...(enabled === undefined ? {} : { supportsGroupAssistant: true, assistantEnabled: enabled }) }, 'manage');
  expect(screen.getByText(replyHint)).toBeTruthy();
  fireEvent.click(screen.getByRole('combobox', { name: `${SHARED}replyMode` }));
  expect(screen.getByRole('option', { name: allLabel })).toBeTruthy();
  const toggle = screen.queryByTestId('bot-group-assistant');
  if (enabled === undefined) { expect(toggle).toBeNull(); return; }
  fireEvent.keyDown(screen.getAllByRole('option')[0]!, { key: 'Escape' });
  fireEvent.click(toggle!);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: expect.objectContaining({ type: 'update', assistant: !enabled, expectedRevision: 1 }) }));
});

it('offers sole human owner one-step leave-and-dissolve even when their own companions are present', async () => {
  renderAt({ ...group(true), supportsDissolve: true });
  expect(screen.queryByRole('button', { name: LEAVE })).toBeNull();
  expect(screen.queryByText(key('leaveBlocked'))).toBeNull();
  fireEvent.click(row('bots.groupChat.lifecycle.leaveAndDissolve'));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'dissolve', expectedRevision: 1 } }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: 'bots.groupChat.lifecycle.leaveAndDissolveNote', confirmVariant: 'destructive' }));
  expect(row(key('manage'))).toBeTruthy();
});

it('requires a new selection if the chosen successor leaves before confirmation', async () => {
  const initial = group(true);
  const peers = ['u1', 'u2'].map(actorId => ({
    actorId, botId: actorId, actorKind: 'human' as const, name: actorId, avatar: '', avatarColor: 'blue',
    status: 'active' as const, isOwned: false, role: 'member' as const,
  }));
  const { update } = renderAt({ ...initial, members: [...initial.members, ...peers] });
  fireEvent.click(row(LEAVE));
  fireEvent.click(await screen.findByTestId('chat-group-transfer-candidate-u2'));
  update({ ...initial, members: [...initial.members, peers[0]!] });
  const confirm = screen.getByTestId('chat-group-transfer-leave-confirm');
  expect(confirm.hasAttribute('disabled')).toBe(true);
  fireEvent.click(confirm);
  expect(mocks.manage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('chat-group-transfer-candidate-u1'));
  fireEvent.click(confirm);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({
    groupId: 'room', action: { type: 'member', actorId: 'me', action: 'leave', transferToActorId: 'u1' },
  }));
});

it('lets an owner with other human members transfer ownership and leave in one dialog step, defaulting to admin', async () => {
  const peerMember = { actorId: 'u1', botId: 'u1', actorKind: 'human' as const, name: 'Early Member', avatar: '', avatarColor: 'blue', status: 'active' as const, isOwned: false, role: 'member' as const };
  const peerAdmin = { actorId: 'u2', botId: 'u2', actorKind: 'human' as const, name: 'Group Admin', avatar: '', avatarColor: 'green', status: 'active' as const, isOwned: false, role: 'admin' as const };
  renderAt({
    ...group(true),
    supportsDissolve: true,
    members: [...group(true).members, peerMember, peerAdmin],
  });
  fireEvent.click(row(LEAVE));
  const adminRadio = await screen.findByTestId('chat-group-transfer-candidate-u2');
  const memberRadio = screen.getByTestId('chat-group-transfer-candidate-u1');
  expect(adminRadio.getAttribute('aria-checked')).toBe('true');
  expect(memberRadio.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(memberRadio);
  expect(memberRadio.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByTestId('chat-group-transfer-leave-confirm'));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({
    groupId: 'room',
    action: { type: 'member', actorId: 'me', action: 'leave', transferToActorId: 'u1' },
  }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it('uses the existing member leave action without changing the group archive state', async () => {
  renderAt(group());
  fireEvent.click(row(LEAVE));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'member', actorId: 'me', action: 'leave' } }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: key('leaveHint'), confirmVariant: 'destructive' }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it('keeps membership untouched when the leave confirmation is cancelled', async () => {
  mocks.confirm.mockResolvedValue(false);
  renderAt(group());
  fireEvent.click(row(LEAVE));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it('keeps the group visible and reports a server rejection of leaving', async () => {
  mocks.manage.mockResolvedValue({ ok: false, errorCode: 'LAST_OWNER' });
  renderAt(group());
  fireEvent.click(row(LEAVE));
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(row(LEAVE)).toBeTruthy();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it('confirms irreversible dissolution directly from main settings and refreshes after success', async () => {
  const peer = { actorId: 'u1', botId: 'u1', actorKind: 'human' as const, name: 'Peer', avatar: '', avatarColor: 'blue', status: 'active' as const, isOwned: false, role: 'member' as const };
  renderAt({ ...group(true), supportsDissolve: true, supportsListRemoval: true, members: [...group(true).members, peer] });
  fireEvent.click(row('bots.groupChat.lifecycle.dissolve'));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'dissolve', expectedRevision: 1 } }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: 'bots.groupChat.lifecycle.dissolveNote', confirmVariant: 'destructive' }));
});
it('disables unsupported lifecycle actions and terminal edits without offering unarchive', async () => {
  const peer = { actorId: 'u1', botId: 'u1', actorKind: 'human' as const, name: 'Peer', avatar: '', avatarColor: 'blue', status: 'active' as const, isOwned: false, role: 'member' as const };
  const settled = renderAt({ ...group(true), members: [...group(true).members, peer] });
  expect((row('bots.groupChat.lifecycle.dissolve') as HTMLButtonElement).disabled).toBe(true);
  expect(queryRow('bots.groupChat.lifecycle.hideOnAllDevices')).toBeNull();
  settled.update({ ...group(true), archived: true, dissolvedAt: '2026-10-15', supportsListRemoval: false });
  expect((row('bots.groupChat.lifecycle.hideOnAllDevices') as HTMLButtonElement).disabled).toBe(true);
  settled.update({ ...group(true), archived: true, dissolvedAt: '2026-10-15', supportsListRemoval: true });
  expect(queryRow(key('manage'))).toBeNull();
  expect(queryRow(key('unarchive'))).toBeNull();
  expect(queryRow('My name')).toBeNull();
  expect((row('bots.groupChat.lifecycle.hideOnAllDevices') as HTMLButtonElement).disabled).toBe(false);
});
it('does not refresh or remove the list on failed personal removal', async () => {
  mocks.manage.mockResolvedValue({ ok: false, errorCode: 'REVISION_CONFLICT' });
  renderAt({ ...group(), archived: true, supportsListRemoval: true });
  fireEvent.click(row('bots.groupChat.lifecycle.hideOnAllDevices'));
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: 'bots.groupChat.lifecycle.hideOnAllDevices',
    confirmText: 'bots.groupChat.lifecycle.hideOnAllDevices',
    description: 'bots.groupChat.lifecycle.hideNote',
  }));
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it('uses the current device roster for invite avatars and falls back to the owned actor without a profile', async () => {
  profiles.list = ['local', 'moved'].map(id => ({ ...activeProfile(id, id), avatar: '🐈' }));
  mocks.cloudActors = [{ id: 'b', externalId: 'moved', homeDeviceId: 'win-b' }];
  const moved = {
    id: 'moved', deviceId: 'win-b', deviceName: 'Office', name: 'Moved', avatar: '🐧', avatarColor: 'blue',
    description: '', preview: '', activityAt: 0, sessionId: null, online: true, connectionKnown: true,
  };
  mocks.ownedBots.mockResolvedValue({ ok: true, bots: [
    { actorId: 'a', botId: 'local', name: 'Local', homeDeviceId: 'win-a', avatar: '🐢' },
    { actorId: 'b', botId: 'moved', name: 'Moved', homeDeviceId: 'win-b', avatar: '🐢' },
    { actorId: 'c', botId: 'missing', name: 'Missing', homeDeviceId: 'win-c', avatar: '🐢' },
  ] });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'chat-group-invite-bots' ? 296 : 0;
  });
  try {
    setRemoteBotsSnapshot([moved]);
    renderAt(group());
    openMenu(screen.getByTestId('chat-group-invite'));
    fireEvent.click(await screen.findByRole('menuitem', { name: name => name.startsWith(key('inviteBotsItem')) }));
    const avatar = async (name: string) => within(await screen.findByRole('menuitem', { name })).getByTestId('bot-avatar').dataset;
    expect(await avatar('Local')).toMatchObject({ avatar: '🐈' });
    expect(await avatar('Moved')).toMatchObject({ avatar: '🐧', device: 'win-b' });
    expect(await avatar('Missing')).toMatchObject({ avatar: '🐢', device: 'win-c' });
    act(() => setRemoteBotsSnapshot([{ ...moved, avatar: '🦊' }]));
    expect((await avatar('Moved')).avatar).toBe('🦊');
  } finally {
    act(() => setRemoteBotsSnapshot([]));
    height.mockRestore();
  }
});

it('gives every member the same invite menu: a friends link only with permission, own teammates one click away', async () => {
  mocks.ownedBots.mockResolvedValue({ ok: true, bots: [{ actorId: 'bot', botId: 'bot', name: 'Partner' }, { actorId: 'spare', botId: 'spare', name: 'Spare' }] });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'chat-group-invite-bots' ? 296 : 0;
  });
  try {
    renderAt({ ...group(true), members: [{ ...group().members[0]! }, { ...group(true).members[1]!, role: 'member' }] });
    openMenu(screen.getByTestId('chat-group-invite'));
    const friends = await screen.findByRole('menuitem', { name: name => name.startsWith(key('inviteFriendsItem')) });
    expect([friends.getAttribute('aria-disabled'), friends.textContent?.includes(key('inviteFriendsLocked'))]).toEqual(['true', true]);
    fireEvent.click(screen.getByRole('menuitem', { name: name => name.startsWith(key('inviteBotsItem')) }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Spare' }));
    await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'member', actorId: 'spare', action: 'invite' } }));
    expect(mocks.toastSuccess).toHaveBeenCalledWith(`${key('inviteBotsAdded')}:Spare`);
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menuitem', { name: 'Partner' })).toBeNull();
  } finally { height.mockRestore(); }
});

it('keeps the original group mounted when opening and closing another owned companion’s capability settings', async () => {
  profiles.list = [activeProfile('bot', 'Partner'), activeProfile('other', 'Other')];
  const room = group(true);
  room.members = [...room.members, {
    actorId: 'other', botId: 'other', actorKind: 'bot', name: 'Other', role: 'member', isOwned: true, guestAccess: 'chat', accessRevision: 1,
    avatar: 'bot', avatarColor: 'blue', status: 'active',
  }];
  renderGroupEntry(room, 'companion:other');
  fireEvent.click(row(`${key('capabilitiesRow')}:Other`));
  const opened = screen.getByTestId('location').textContent ?? '';
  const settings = screen.queryByTestId('bot-settings');
  const dialog = screen.queryByRole('dialog');
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect({
    opened,
    botId: settings?.getAttribute('data-bot-id'),
    page: settings?.getAttribute('data-initial-page'),
    scope: dialog?.textContent?.includes(`${key('capabilityScope')}:Other`) ?? false,
    closed: screen.getByTestId('location').textContent,
    groupMounted: screen.queryByTestId('group-chat') !== null,
  }).toEqual({
    opened: expect.stringContaining('/bots/groups/room?'),
    botId: 'other',
    page: 'capabilities',
    scope: true,
    closed: '/bots/groups/room',
    groupMounted: true,
  });
});

it('returns a paused companion’s capability settings to the original group instead of the teammate list', async () => {
  profiles.list = [activeProfile('bot', 'Partner', 'paused')];
  renderGroupEntry(group(true), 'companion:bot');
  fireEvent.click(row(`${key('capabilitiesRow')}:Partner`));
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByTestId('location').textContent).toBe('/bots/groups/room');
  expect(screen.getByTestId('group-chat')).toBeTruthy();
});

it('keeps the private chat settings entry on that companion', async () => {
  profiles.list = [activeProfile('bot', 'Partner'), activeProfile('other', 'Other')];
  render(<RouterProvider router={createMemoryRouter([
    { path: '/bots/:botId', element: <><LocationProbe /><BotSettingsDrawer /></> },
    { path: '/bots/groups/:groupId', element: <LocationProbe /> },
  ], { initialEntries: ['/bots/bot?settings=1&settingsPage=capabilities&settingsBot=other'] })} />);
  expect(screen.getByTestId('bot-settings').getAttribute('data-bot-id')).toBe('bot');
  expect(screen.getByTestId('bot-settings').getAttribute('data-initial-page')).toBe('capabilities');
  expect(screen.queryByText(`${key('capabilityScope')}:Other`)).toBeNull();
  expect(screen.queryByText(`${key('capabilityScope')}:Partner`)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const closed = new URL(screen.getByTestId('location').textContent ?? '', 'https://cindy.local');
  expect(closed.pathname).toBe('/bots/bot');
  expect(closed.searchParams.get('settings')).toBeNull();
});

it('supports left-click and right-click @-mention in the Members tab without adding management buttons for non-managers', async () => {
  const onMention = vi.fn();
  const data: BotGroupSummary = {
    ...group(),
    assistantEnabled: true,
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'My name', role: 'member', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'lin', botId: 'lin', actorKind: 'human', isSelf: false, name: 'Lin', role: 'member', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'paused-bot', botId: 'paused-bot', actorKind: 'bot', isOwned: false, name: 'Sleepy', role: 'member', status: 'paused', avatar: '', avatarColor: '' },
    ],
  };
  render(<MemoryRouter><ChatGroupSettings group={data} onMentionMember={onMention} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  const membersSection = within(screen.getByTestId('chat-group-members'));
  expect(membersSection.queryByTestId('chat-group-member-menu')).toBeNull();
  const mentionButtons = membersSection.getAllByRole('button', { name: 'bots.groupChat.mention.memberAction:Lin' });
  expect(mentionButtons).toHaveLength(2);
  fireEvent.click(mentionButtons[1]!);
  expect(onMention).toHaveBeenCalledWith(expect.objectContaining({ botId: 'lin' }));
  expect(membersSection.queryByRole('button', { name: 'bots.groupChat.mention.memberAction:My name' })).toBeNull();
  expect(membersSection.queryByRole('button', { name: 'bots.groupChat.mention.memberAction:Sleepy' })).toBeNull();
  fireEvent.contextMenu(screen.getByText('Lin'), { clientX: 100, clientY: 120 });
  const mentionItem = await screen.findByRole('menuitem', { name: 'bots.groupChat.mention.memberAction:Lin' });
  fireEvent.click(mentionItem);
  expect(onMention).toHaveBeenCalledTimes(2);
});

it('reads the saved remote model from its own catalog and follows the profile again on reset', async () => {
  renderAt(group(true), 'companion:bot');
  await screen.findByTestId('chat-group-bot-controls');
  await waitFor(() => expect(mocks.groupBotSettingsGet).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Select remote model' }));
  await waitFor(() => expect(mocks.groupBotSettingsSet).toHaveBeenCalledWith({
    groupId: 'room', botId: 'bot', patch: { modelRoute: expect.objectContaining({
      model: 'remote-opus', providerId: 'remote-sub', agentDeviceId: 'linux',
    }) },
  }));
  expect(screen.getByTestId('mock-model-selector').getAttribute('data-device')).toBe('linux');
  fireEvent.click(screen.getByRole('button', { name: key('botControls.model.resetToBot') }));
  await waitFor(() => expect(screen.getByTestId('mock-model-selector').hasAttribute('data-device')).toBe(false));
});

it.each(['group-home', 'demoted-copy'])('keeps local-only override controls off a remote companion: %s', async source => {
  const data = group(true);
  if (source === 'group-home') data.members[1]!.homeDeviceId = 'win-b';
  else mocks.demotedBotIds = ['bot'];
  renderAt(data, 'companion:bot');
  expect(await screen.findByText(key('removeOwn'))).toBeTruthy();
  expect(screen.queryByTestId('chat-group-bot-controls')).toBeNull();
  expect(mocks.groupBotSettingsGet).not.toHaveBeenCalled();
});

it('renders full per-group companion controls and persists prompt, read-only project tier, and guest resume', async () => {
  const bc = (sub: string) => `bots.groupChat.server.settings.botControls.${sub}`;
  mocks.groupBotSettingsGet.mockResolvedValueOnce({
    settings: {
      projectMode: 'follow',
      projectDir: null,
      modelRoute: null,
      systemPrompt: '',
      allowGuestMemory: false,
      whoCanAsk: 'all',
      trustedMemberIds: [],
      guestPermission: 'chat',
      idleGuestLimitEnabled: true,
      idleGuestLimitMax: 3,
    },
    runtime: { consecutiveGuestReplies: 3, guestPaused: true, lastOwnerSeq: '10' },
    effectiveProjectDir: '/repos/cindy',
    availableProjects: [{ path: '/repos/cindy', name: 'cindy' }],
  });
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'Owner', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'lin', botId: 'lin', actorKind: 'human', isSelf: false, name: 'Lin', role: 'member', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'bot-actor', botId: 'bot', actorKind: 'bot', isOwned: true, name: 'Partner', role: 'member', status: 'active', avatar: '', avatarColor: '', guestAccess: 'chat', accessRevision: 2 },
    ],
  };
  renderAt(data, 'companion:bot-actor');
  expect(await screen.findByTestId('chat-group-bot-controls')).toBeTruthy();

  const resumeBtn = await screen.findByRole('button', { name: bc('idleLimit.resume') }) as HTMLButtonElement;
  await waitFor(() => expect(resumeBtn.disabled).toBe(false));
  fireEvent.click(resumeBtn);
  await waitFor(() => expect(mocks.groupBotSettingsResume).toHaveBeenCalledWith({ groupId: data.id, botId: 'bot' }));

  fireEvent.click(screen.getByRole('button', { name: bc('systemPrompt.edit') }));
  const saveBtn = await screen.findByRole('button', { name: key('save') });
  const promptInput = screen.getByPlaceholderText(bc('systemPrompt.placeholder'));
  fireEvent.change(promptInput, { target: { value: 'Keep answers brief and Cindy-only.' } });
  fireEvent.click(saveBtn);
  await waitFor(() => expect(mocks.groupBotSettingsSet).toHaveBeenCalledWith({
    groupId: data.id,
    botId: 'bot',
    patch: { systemPrompt: 'Keep answers brief and Cindy-only.' },
  }));

  fireEvent.click(screen.getByRole('radio', { name: new RegExp(bc('guestPerm.readOnlyTitle')) }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({
    groupId: data.id,
    action: { type: 'botAccess', actorId: 'bot-actor', access: 'tools', expectedRevision: 2 },
  }));
  await waitFor(() => expect(mocks.groupBotSettingsSet).toHaveBeenCalledWith({
    groupId: data.id,
    botId: 'bot',
    patch: { guestPermission: 'read-only-project' },
  }));
});

it('shows the named tools hint in the companion access editor', () => {
  const data = group(true);
  data.members[1] = { ...data.members[1]!, botId: 'unlisted', guestAccess: 'tools' };
  renderAt(data, 'companion:bot');
  expect(screen.getByRole('radio', { name: new RegExp(key('accessToolsTitle')) }).textContent)
    .toContain(`${key('accessToolsHint')}:Partner`);
});

it('shows the tools disclosure before granting access from chat', async () => {
  const data = group(true);
  data.members[1] = { ...data.members[1]!, botId: 'unlisted' };
  renderAt(data, 'companion:bot');
  mocks.confirm.mockResolvedValueOnce(false);
  await act(async () => fireEvent.click(screen.getByRole('radio', { name: new RegExp(key('accessToolsTitle')) })));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: key('toolsHint') }));
});

it.each([
  ['readOnly', 'read-only-project'],
  ['auto', 'auto'],
  ['sameAsOwner', 'same-as-owner'],
] as const)('shows the guest messaging limit in %s controls and any confirmation', async (choice, permission) => {
  renderAt(group(true), 'companion:bot');
  const prefix = key('botControls.guestPerm');
  const radio = await screen.findByRole('radio', { name: new RegExp(`${prefix}.${choice}Title`) });
  expect(radio.textContent).toContain(`${prefix}.${choice}Hint:Partner`);
  if (permission !== 'read-only-project') {
    await waitFor(() => expect((radio as HTMLButtonElement).disabled).toBe(false));
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(radio); });
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: `${key(`botControls.permissionConfirm.${permission}.description`)}:Partner`,
    }));
  }
  for (const [locale, restriction] of [
    [zhCN, '其他成员提问时，伙伴不能向其他任务发消息'],
    [en, 'When other members ask, the buddy cannot send messages to other sessions'],
  ] as const) {
    const controls = locale.bots.groupChat.server.settings.botControls;
    expect(controls.guestPerm[`${choice}Hint` as const]).toContain(restriction);
    if (permission !== 'read-only-project') {
      expect(controls.permissionConfirm[permission].description).toContain(restriction);
    }
  }
});

it.each(['toolsHint', 'accessToolsHint', 'ownedMemberAccessToolsHint', 'memberAccessToolsHint'] as const)(
  'explains the guest task messaging restriction in %s',
  hint => {
    expect(zhCN.bots.groupChat.server.settings[hint]).toContain('其他成员提问时，伙伴不能向其他任务发消息');
    expect(en.bots.groupChat.server.settings[hint]).toContain('When other members ask, the buddy cannot send messages to other sessions');
  },
);

it('shows inline access hints for active personal companions with owner vs member wording while leaving assistant, paused, and human rows unchanged', () => {
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, isOwned: true, name: 'My name', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'cindy', botId: 'cindy', actorKind: 'bot', assistant: true, isOwned: false, name: 'Cindy', role: 'member', status: 'active', guestAccess: 'none', avatar: '', avatarColor: '' },
      { actorId: 'own-none', botId: 'own-none', actorKind: 'bot', isOwned: true, name: 'OwnNone', role: 'member', status: 'active', guestAccess: 'none', avatar: '', avatarColor: '' },
      { actorId: 'own-chat', botId: 'own-chat', actorKind: 'bot', isOwned: true, name: 'OwnChat', role: 'member', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'own-tools', botId: 'own-tools', actorKind: 'bot', isOwned: true, name: 'OwnTools', role: 'member', status: 'active', guestAccess: 'tools', avatar: '', avatarColor: '' },
      { actorId: 'other-none', botId: 'other-none', actorKind: 'bot', isOwned: false, name: 'OtherNone', role: 'member', status: 'active', guestAccess: 'none', avatar: '', avatarColor: '' },
      { actorId: 'other-chat', botId: 'other-chat', actorKind: 'bot', isOwned: false, name: 'OtherChat', role: 'member', status: 'active', guestAccess: 'chat', avatar: '', avatarColor: '' },
      { actorId: 'other-tools', botId: 'other-tools', actorKind: 'bot', isOwned: false, name: 'OtherTools', role: 'member', status: 'active', guestAccess: 'tools', avatar: '', avatarColor: '' },
      { actorId: 'paused-own', botId: 'paused-own', actorKind: 'bot', isOwned: true, name: 'PausedOwn', role: 'member', status: 'paused', guestAccess: 'none', avatar: '', avatarColor: '' },
    ],
  };
  renderAt(data);
  fireEvent.click(screen.getByRole('tab', { name: /bots\.groupChat\.settings\.members/ }));
  const membersSection = within(screen.getByTestId('chat-group-members'));
  const rowOf = (name: string) => membersSection.getByText(name).closest('[class*="px-4"]') as HTMLElement;

  expect(rowOf('Cindy').textContent).toContain(key('assistantHint'));
  expect(rowOf('Cindy').textContent).not.toContain(key('accessNoneHint'));
  expect(rowOf('Cindy').textContent).not.toContain(key('memberAccessNoneHint'));

  expect(rowOf('OwnNone').textContent).toContain(`${key('teammateTag')} · ${key('accessNone')}`);
  expect(rowOf('OwnNone').textContent).toContain(`${key('accessNoneHint')}:OwnNone`);
  expect(rowOf('OwnChat').textContent).toContain(`${key('teammateTag')} · ${key('accessChat')}`);
  expect(rowOf('OwnChat').textContent).toContain(`${key('ownedMemberAccessChatHint')}:OwnChat`);
  expect(rowOf('OwnChat').textContent).not.toContain(key('accessChatHint'));
  expect(rowOf('OwnTools').textContent).toContain(`${key('teammateTag')} · ${key('accessTools')}`);
  expect(rowOf('OwnTools').textContent).toContain(`${key('ownedMemberAccessToolsHint')}:OwnTools`);
  expect(rowOf('OwnTools').textContent).not.toContain(key('accessToolsHint'));

  expect(rowOf('OtherNone').textContent).toContain(`${key('teammateTag')} · ${key('accessNone')}`);
  expect(rowOf('OtherNone').textContent).toContain(key('memberAccessNoneHint'));
  expect(rowOf('OtherNone').textContent).not.toContain(key('accessNoneHint'));
  expect(rowOf('OtherChat').textContent).toContain(`${key('teammateTag')} · ${key('accessChat')}`);
  expect(rowOf('OtherChat').textContent).toContain(key('memberAccessChatHint'));
  expect(rowOf('OtherChat').textContent).not.toContain(key('accessChatHint'));
  expect(rowOf('OtherTools').textContent).toContain(`${key('teammateTag')} · ${key('accessTools')}`);
  expect(rowOf('OtherTools').textContent).toContain(key('memberAccessToolsHint'));
  expect(rowOf('OtherTools').textContent).not.toContain(key('accessToolsHint'));

  expect(rowOf('PausedOwn').textContent).toContain(`${key('teammateTag')} · ${key('paused')}`);
  expect(rowOf('PausedOwn').textContent).not.toContain(key('accessNoneHint'));
  expect(rowOf('PausedOwn').textContent).not.toContain(key('memberAccessNoneHint'));

  expect(rowOf('My name').textContent).toContain(key('owner'));
  expect(rowOf('My name').textContent).not.toContain('Access');
});

it('drops a guest permission confirmed after the account changed', async () => {
  const bc = (sub: string) => `bots.groupChat.server.settings.botControls.${sub}`;
  let answer!: (confirmed: boolean) => void;
  mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'Owner', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'bot-actor', botId: 'bot', actorKind: 'bot', isOwned: true, name: 'Partner', role: 'member', status: 'active', avatar: '', avatarColor: '', guestAccess: 'chat', accessRevision: 2 },
    ],
  };
  renderAt(data, 'companion:bot-actor');
  const radio = await screen.findByRole('radio', { name: new RegExp(bc('guestPerm.sameAsOwnerTitle')) }) as HTMLInputElement;
  await waitFor(() => expect(radio.disabled).toBe(false));
  fireEvent.click(radio);
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
  mocks.ownerGeneration = 2;
  await act(async () => { answer(true); });
  expect(mocks.groupBotSettingsSet).not.toHaveBeenCalled();
  expect(mocks.manage).not.toHaveBeenCalled();
});

it('renders aligned per-group controls for an online remote companion, persists edits on its home device, and opens remote capabilities', async () => {
  const bc = (sub: string) => `bots.groupChat.server.settings.botControls.${sub}`;
  let remoteState = {
    settings: {
      projectMode: 'follow' as const,
      projectDir: null as string | null,
      modelRoute: null,
      systemPrompt: '',
      allowGuestMemory: false,
      whoCanAsk: 'all' as const,
      trustedMemberIds: [] as string[],
      guestPermission: 'chat' as const,
      idleGuestLimitEnabled: true,
      idleGuestLimitMax: 3,
    },
    runtime: { consecutiveGuestReplies: 3, guestPaused: true, lastOwnerSeq: '10' as string | null },
    effectiveProjectDir: '/repos/remote-game',
    availableProjects: [{ path: '/repos/remote-game', name: 'remote-game' }],
    botProfile: { agentKind: 'codex' as const, model: 'gpt-5', providerId: null, agentDeviceId: null, effort: 'high' },
  };
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) {
      return { collections: [{ id: 'teammates', actions: [{ id: BOT_SETTINGS_ACTION_ID }] }] };
    }
    if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) {
      const req = args[0] as { input?: { op?: string; args?: Record<string, unknown> } };
      const op = req.input?.op;
      if (op === 'caps') {
        return {
          result: {
            ok: true,
            value: { version: 1, ops: ['caps', 'groupSettings.list', 'groupSettings.get', 'groupSettings.set', 'groupSettings.resumeGuests'] },
          },
        };
      }
      if (op === 'groupSettings.list') {
        return { result: { ok: true, value: { bot: { settings: remoteState.settings, runtime: remoteState.runtime } } } };
      }
      if (op === 'groupSettings.get') {
        return { result: { ok: true, value: remoteState } };
      }
      if (op === 'groupSettings.set') {
        const patch = (req.input?.args?.patch ?? {}) as Record<string, unknown>;
        remoteState = { ...remoteState, settings: { ...remoteState.settings, ...patch } };
        return { result: { ok: true, value: remoteState } };
      }
      if (op === 'groupSettings.resumeGuests') {
        remoteState = { ...remoteState, runtime: { ...remoteState.runtime, consecutiveGuestReplies: 0, guestPaused: false } };
        return { result: { ok: true, value: remoteState } };
      }
    }
    throw new Error(`unexpected invoke ${channel}`);
  });
  window.electronAPI.deviceLink = { invoke } as unknown as typeof window.electronAPI.deviceLink;
  mocks.deviceList = [{ deviceId: 'win-b', name: 'Studio Win', online: true, remoteControlEnabled: true, isSelf: false }];
  mocks.cloudActors = [{ id: 'bot-actor', externalId: 'bot', homeDeviceId: 'win-b', online: true, name: 'XD Game' }];
  mocks.remoteBots = [{
    id: 'bot', deviceId: 'win-b', deviceName: 'Studio Win', name: 'XD Game', avatar: '', avatarColor: 'violet',
    description: '', preview: '', activityAt: 0, sessionId: null, online: true, connectionKnown: true,
  }];
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'Owner', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'lin', botId: 'lin', actorKind: 'human', isSelf: false, name: 'Lin', role: 'member', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'bot-actor', botId: 'bot-actor', actorKind: 'bot', isOwned: true, homeDeviceId: 'win-b', name: 'XD Game', role: 'member', status: 'active', avatar: '', avatarColor: '', guestAccess: 'chat', accessRevision: 2 },
    ],
  };

  renderGroupEntry(data, 'companion:bot-actor');
  expect(await screen.findByTestId('chat-group-bot-controls')).toBeTruthy();
  expect(screen.getByText(bc('scopeCaptionRemote'))).toBeTruthy();
  expect(mocks.groupBotSettingsGet).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalledWith(
    'win-b',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({ input: expect.objectContaining({ op: 'groupSettings.list' }) })],
  );

  const resumeBtn = await screen.findByRole('button', { name: bc('idleLimit.resume') }) as HTMLButtonElement;
  await waitFor(() => expect(resumeBtn.disabled).toBe(false));
  fireEvent.click(resumeBtn);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(
    'win-b',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({
      collectionId: 'teammates',
      actionId: BOT_SETTINGS_ACTION_ID,
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot' },
      input: { v: 1, op: 'groupSettings.resumeGuests', args: { groupId: data.id } },
    })],
  ));

  fireEvent.click(screen.getByRole('radio', { name: new RegExp(bc('guestPerm.readOnlyTitle')) }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(
    'win-b',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({
      input: { v: 1, op: 'groupSettings.set', args: { groupId: data.id, patch: { guestPermission: 'read-only-project' } } },
    })],
  ));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({
    groupId: data.id,
    action: { type: 'botAccess', actorId: 'bot-actor', access: 'tools', expectedRevision: 2 },
  }));
  expect(mocks.groupBotSettingsSet).not.toHaveBeenCalled();

  fireEvent.click(row(key('capabilitiesRow')));
  const remoteDrawer = await screen.findByTestId('remote-bot-settings');
  expect(remoteDrawer.getAttribute('data-device-id')).toBe('win-b');
  expect(remoteDrawer.getAttribute('data-bot-id')).toBe('bot');
  expect(remoteDrawer.getAttribute('data-initial-page')).toBe('capabilities');
});

it.each(['offline', 'control-off', 'unsupported', 'failed-then-retry', 'get-failed-then-retry'] as const)(
  'falls back cleanly with an explanatory notice when a remote companion host is %s',
  async (scenario) => {
    const bc = (sub: string) => `bots.groupChat.server.settings.botControls.${sub}`;
    let failCapsOnce = scenario === 'failed-then-retry';
    let failGetOnce = scenario === 'get-failed-then-retry';
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (failCapsOnce) {
        failCapsOnce = false;
        throw new Error('temporary network drop');
      }
      if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) {
        return { collections: [{ id: 'teammates', actions: [{ id: BOT_SETTINGS_ACTION_ID }] }] };
      }
      if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) {
        const req = args[0] as { input?: { op?: string } };
        if (req.input?.op === 'caps') {
          return {
            result: {
              ok: true,
              value: {
                version: 1,
                ops: scenario === 'unsupported'
                  ? ['caps', 'profile.get']
                  : ['caps', 'groupSettings.get', 'groupSettings.set', 'groupSettings.resumeGuests'],
              },
            },
          };
        }
        if (req.input?.op === 'groupSettings.get') {
          if (failGetOnce) {
            failGetOnce = false;
            throw new Error('temporary read failure');
          }
          return {
            result: {
              ok: true,
              value: {
                settings: {
                  projectMode: 'follow', projectDir: null, modelRoute: null, systemPrompt: '',
                  allowGuestMemory: false, whoCanAsk: 'all', trustedMemberIds: [],
                  guestPermission: 'chat', idleGuestLimitEnabled: false, idleGuestLimitMax: 5,
                },
                runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null },
                effectiveProjectDir: null,
                availableProjects: [],
              },
            },
          };
        }
      }
      throw new Error(`unexpected ${channel}`);
    });
    window.electronAPI.deviceLink = { invoke } as unknown as typeof window.electronAPI.deviceLink;
    mocks.deviceList = [{
      deviceId: 'win-b',
      name: 'Studio Win',
      online: scenario !== 'offline',
      remoteControlEnabled: scenario !== 'control-off',
      isSelf: false,
    }];
    const data = group(true);
    data.members[1]!.homeDeviceId = 'win-b';

    renderAt(data, 'companion:bot');
    const expectedNotice = scenario === 'offline'
      ? bc('remoteOfflineNotice')
      : scenario === 'control-off'
        ? bc('remoteControlOffNotice')
        : scenario === 'unsupported'
          ? bc('remoteUnsupportedNotice')
          : bc('remoteLoadFailedNotice');
    expect(await screen.findByText(expectedNotice)).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: `${key('accessQuestion')}:Partner` })).toBeTruthy();

    if (scenario === 'failed-then-retry' || scenario === 'get-failed-then-retry') {
      fireEvent.click(screen.getByRole('button', { name: bc('remoteRetry') }));
      expect(await screen.findByTestId('chat-group-bot-controls')).toBeTruthy();
    }
  },
);

it('confirms tightening org group joinScope to org_only and disables public address when active', async () => {
  mocks.confirm.mockResolvedValueOnce(true);
  const data = group(true);
  data.orgName = 'Acme Corp';
  data.supportsJoinControl = true;
  data.joinScope = 'any';
  data.joinVerification = 'open';
  data.memberInvitePermission = 'all_members';
  data.botInvitePermission = 'org_members';
  data.publicAddress = 'acme-public';
  data.members.push({ actorId: 'ext-1', botId: 'ext-1', name: 'Guest', avatar: '', avatarColor: '#000', status: 'active', actorKind: 'human', role: 'member', external: true });

  renderAt(data, 'manage');
  const scopeSelect = screen.getByRole('combobox', { name: key('joinScope') });
  fireEvent.click(scopeSelect);
  await act(async () => fireEvent.click(screen.getByRole('option', { name: key('joinScopeOrgOnly') })));
  expect(mocks.confirm).toHaveBeenCalledOnce();
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({
    groupId: 'room',
    action: expect.objectContaining({
      type: 'update',
      joinScope: 'org_only',
      disablePublicAddress: true,
    }),
  }));
});

it('wires remote plugin engines and modelGroups in ChatGroupBotControls and avoids binding ACP share as provider catalog', async () => {
  const agyProviderId = 'acp-plugin:antigravity:agy';
  let remoteState = {
    settings: {
      projectMode: 'follow' as const,
      projectDir: null as string | null,
      modelRoute: null as Record<string, unknown> | null,
      systemPrompt: '',
      allowGuestMemory: false,
      whoCanAsk: 'all' as const,
      trustedMemberIds: [] as string[],
      guestPermission: 'chat' as const,
      idleGuestLimitEnabled: false,
      idleGuestLimitMax: 5,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null as string | null },
    effectiveProjectDir: '/repos/filo',
    availableProjects: [{ path: '/repos/filo', name: 'filo' }],
    botProfile: {
      agentKind: 'acp' as const,
      model: 'gemini-4-neon',
      providerId: agyProviderId,
      agentDeviceId: 'share:agy',
      effort: 'high',
    },
    modelGroups: {
      routes: [{
        id: 'remote-smart',
        name: 'Studio Auto',
        strategy: 'order' as const,
        candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.4' }],
      }],
    },
  };
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) {
      return { collections: [{ id: 'teammates', actions: [{ id: BOT_SETTINGS_ACTION_ID }] }] };
    }
    const req = args[0] as { input?: { op?: string; args?: Record<string, unknown> } };
    if (req.input?.op === 'caps') {
      return { result: { ok: true, value: { version: 1, ops: ['caps', 'groupSettings.get', 'groupSettings.set', 'groupSettings.resumeGuests'] } } };
    }
    if (req.input?.op === 'groupSettings.get') {
      return { result: { ok: true, value: remoteState } };
    }
    if (req.input?.op === 'groupSettings.set') {
      const patch = (req.input?.args?.patch ?? {}) as Record<string, unknown>;
      remoteState = { ...remoteState, settings: { ...remoteState.settings, ...patch } };
      return { result: { ok: true, value: remoteState } };
    }
    throw new Error(`unexpected ${channel}`);
  });
  window.electronAPI.deviceLink = { invoke } as unknown as typeof window.electronAPI.deviceLink;
  mocks.deviceList = [{ deviceId: 'mac-studio', name: 'Mac Studio', online: true, remoteControlEnabled: true, isSelf: false }];
  mocks.cloudActors = [{ id: 'filo-actor', externalId: 'filo', homeDeviceId: 'mac-studio', online: true, name: 'Filo' }];
  mocks.hostLocations = [{
    agentDeviceId: 'share:agy',
    name: 'Shared Antigravity',
    favoriteSource: { shareId: 'agy', memberId: 'm1', providerId: agyProviderId, owner: { region: 'global' } },
  }];
  mocks.devicePluginEngines = new Map([[
    'model-catalog:["mac-studio","share:agy"]',
    [{
      key: 'antigravity:agy',
      providerId: agyProviderId,
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      remoteUse: { supported: true, enabled: true, shareSupported: true },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    }],
  ]]);
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'Owner', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'filo-actor', botId: 'filo-actor', actorKind: 'bot', isOwned: true, homeDeviceId: 'mac-studio', name: 'Filo', role: 'member', status: 'active', avatar: '', avatarColor: '', guestAccess: 'chat', accessRevision: 2 },
    ],
  };

  renderAt(data, 'companion:filo-actor');
  expect(await screen.findByTestId('chat-group-bot-controls')).toBeTruthy();
  expect(screen.getByTestId('mock-model-selector').getAttribute('data-device')).toBe('mac-studio');
  expect(mocks.lastModelSelectorProps?.currentProviderId).toBeNull();
  expect(mocks.lastModelSelectorProps?.pluginEngines).toMatchObject({
    active: { providerId: agyProviderId, deviceId: 'share:agy', modelId: 'gemini-4-neon', effort: 'high' },
  });

  fireEvent.click(screen.getByRole('button', { name: 'Select model group' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(
    'mac-studio',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({
      input: {
        v: 1,
        op: 'groupSettings.set',
        args: {
          groupId: data.id,
          patch: {
            modelRoute: expect.objectContaining({
              agentKind: 'codex',
              model: 'gpt-5.4',
              providerId: 'openai',
              modelGroup: 'remote-smart',
            }),
          },
        },
      },
    })],
  ));

  fireEvent.click(screen.getByRole('button', { name: 'Select plugin engine' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(
    'mac-studio',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({
      input: {
        v: 1,
        op: 'groupSettings.set',
        args: {
          groupId: data.id,
          patch: {
            modelRoute: expect.objectContaining({
              agentKind: 'acp',
              model: 'gemini-4-neon',
              providerId: agyProviderId,
              agentDeviceId: 'share:agy',
              modelGroup: null,
            }),
          },
        },
      },
    })],
  ));
  mocks.hostLocations = undefined;
  mocks.devicePluginEngines = new Map();
});

it('clears saved high effort when reselecting a model with no supported effort in group runtime settings', async () => {
  mocks.groupBotSettingsGet.mockResolvedValueOnce({
    settings: {
      projectMode: 'follow', projectDir: null,
      modelRoute: { agentKind: 'codex' as const, model: 'custom-topic', providerId: 'topic-source', effort: 'high' },
      systemPrompt: '', allowGuestMemory: false, whoCanAsk: 'all', trustedMemberIds: [],
      guestPermission: 'chat', idleGuestLimitEnabled: false, idleGuestLimitMax: 5,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null },
    effectiveProjectDir: null, availableProjects: [],
  });
  renderAt(group(true), 'companion:bot');
  await screen.findByTestId('chat-group-bot-controls');
  await waitFor(() => expect(mocks.groupBotSettingsGet).toHaveBeenCalled());

  fireEvent.click(screen.getByRole('button', { name: 'Select model without effort' }));
  await waitFor(() => expect(mocks.groupBotSettingsSet).toHaveBeenCalledWith({
    groupId: 'room', botId: 'bot', patch: { modelRoute: expect.objectContaining({
      agentKind: 'codex', model: 'custom-topic', providerId: 'topic-source', effort: null,
    }) },
  }));

  mocks.groupBotSettingsSet.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Switch provider without effort' }));
  await waitFor(() => expect(mocks.groupBotSettingsSet).toHaveBeenCalledWith({
    groupId: 'room', botId: 'bot', patch: { modelRoute: expect.objectContaining({
      agentKind: 'codex', model: 'custom-topic', providerId: 'topic-source', effort: null,
    }) },
  }));
});

it('does not leak stale effort when picking a remote model group without an explicit effort', async () => {
  const agyProviderId = 'acp-plugin:antigravity:agy';
  let remoteState = {
    settings: {
      projectMode: 'follow' as const, projectDir: null as string | null, modelRoute: null as Record<string, unknown> | null,
      systemPrompt: '', allowGuestMemory: false, whoCanAsk: 'all' as const, trustedMemberIds: [] as string[],
      guestPermission: 'chat' as const, idleGuestLimitEnabled: false, idleGuestLimitMax: 5,
    },
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null as string | null },
    effectiveProjectDir: '/repos/filo', availableProjects: [{ path: '/repos/filo', name: 'filo' }],
    botProfile: { agentKind: 'acp' as const, model: 'gemini-4-neon', providerId: agyProviderId, agentDeviceId: 'share:agy', effort: 'high' },
    modelGroups: {
      routes: [{
        id: 'remote-smart', name: 'Studio Auto', strategy: 'order' as const,
        candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.4' }],
      }],
    },
  };
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) {
      return { collections: [{ id: 'teammates', actions: [{ id: BOT_SETTINGS_ACTION_ID }] }] };
    }
    const req = args[0] as { input?: { op?: string; args?: Record<string, unknown> } };
    if (req.input?.op === 'caps') {
      return { result: { ok: true, value: { version: 1, ops: ['caps', 'groupSettings.get', 'groupSettings.set', 'groupSettings.resumeGuests'] } } };
    }
    if (req.input?.op === 'groupSettings.get') return { result: { ok: true, value: remoteState } };
    if (req.input?.op === 'groupSettings.set') {
      const patch = (req.input?.args?.patch ?? {}) as Record<string, unknown>;
      remoteState = { ...remoteState, settings: { ...remoteState.settings, ...patch } };
      return { result: { ok: true, value: remoteState } };
    }
    throw new Error(`unexpected ${channel}`);
  });
  window.electronAPI.deviceLink = { invoke } as unknown as typeof window.electronAPI.deviceLink;
  mocks.deviceList = [{ deviceId: 'mac-studio', name: 'Mac Studio', online: true, remoteControlEnabled: true, isSelf: false }];
  mocks.cloudActors = [{ id: 'filo-actor', externalId: 'filo', homeDeviceId: 'mac-studio', online: true, name: 'Filo' }];
  mocks.hostLocations = [];
  mocks.devicePluginEngines = new Map();
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'Owner', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'filo-actor', botId: 'filo-actor', actorKind: 'bot', isOwned: true, homeDeviceId: 'mac-studio', name: 'Filo', role: 'member', status: 'active', avatar: '', avatarColor: '', guestAccess: 'chat', accessRevision: 2 },
    ],
  };
  renderAt(data, 'companion:filo-actor');
  await screen.findByTestId('chat-group-bot-controls');
  fireEvent.click(screen.getByRole('button', { name: 'Select model group' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(
    'mac-studio',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({
      input: {
        v: 1, op: 'groupSettings.set',
        args: { groupId: data.id, patch: { modelRoute: expect.objectContaining({ modelGroup: 'remote-smart', effort: null }) } },
      },
    })],
  ));
  mocks.hostLocations = undefined;
  mocks.devicePluginEngines = new Map();
});

it('recovers remote group bot controls when effectiveBotId resolves from actor id to external bot id', async () => {
  const failedActorReads: string[] = [];
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) {
      return { collections: [{ id: 'teammates', actions: [{ id: BOT_SETTINGS_ACTION_ID }] }] };
    }
    const req = args[0] as { resourceRef?: { id?: string }; input?: { op?: string } };
    if (req.input?.op === 'caps') {
      return { result: { ok: true, value: { version: 1, ops: ['caps', 'groupSettings.get', 'groupSettings.set', 'groupSettings.resumeGuests'] } } };
    }
    if (req.input?.op === 'groupSettings.get') {
      if (req.resourceRef?.id === 'filo-actor') {
        failedActorReads.push('filo-actor');
        throw new Error('NOT_FOUND');
      }
      return {
        result: {
          ok: true,
          value: {
            settings: {
              projectMode: 'follow', projectDir: null, modelRoute: null,
              systemPrompt: '', allowGuestMemory: false, whoCanAsk: 'all', trustedMemberIds: [],
              guestPermission: 'chat', idleGuestLimitEnabled: false, idleGuestLimitMax: 5,
            },
            runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null },
            effectiveProjectDir: '/repos/filo', availableProjects: [{ path: '/repos/filo', name: 'filo' }],
          },
        },
      };
    }
    throw new Error(`unexpected ${channel}`);
  });
  window.electronAPI.deviceLink = { invoke } as unknown as typeof window.electronAPI.deviceLink;
  mocks.deviceList = [{ deviceId: 'mac-studio', name: 'Mac Studio', online: true, remoteControlEnabled: true, isSelf: false }];
  mocks.cloudActors = [];
  const data: BotGroupSummary = {
    ...group(true),
    members: [
      { actorId: 'me', botId: 'me', actorKind: 'human', isSelf: true, name: 'Owner', role: 'owner', status: 'active', avatar: '', avatarColor: '' },
      { actorId: 'filo-actor', botId: 'filo-actor', actorKind: 'bot', isOwned: true, homeDeviceId: 'mac-studio', name: 'Filo', role: 'member', status: 'active', avatar: '', avatarColor: '', guestAccess: 'chat', accessRevision: 2 },
    ],
  };
  const view = renderAt(data, 'companion:filo-actor');
  await screen.findByTestId('remote-group-bot-controls-fallback');
  expect(failedActorReads).toEqual(['filo-actor']);
  mocks.cloudActors = [{ id: 'filo-actor', externalId: 'filo', homeDeviceId: 'mac-studio', online: true, name: 'Filo' }];
  view.update(data);
  await screen.findByTestId('chat-group-bot-controls');
  expect(failedActorReads).toEqual(['filo-actor']);
  expect(invoke).toHaveBeenCalledWith(
    'mac-studio',
    REMOTE_RESOURCE_INVOKE_CHANNEL,
    [expect.objectContaining({
      resourceRef: expect.objectContaining({ id: 'filo' }),
      input: expect.objectContaining({ op: 'groupSettings.get' }),
    })],
  );
});

it('does not read remote group bot settings again until the capability re-probe finishes after retry', async () => {
  let capsCalls = 0;
  let settingsReads = 0;
  let releaseSecondProbe!: () => void;
  const secondProbe = new Promise<void>((resolve) => { releaseSecondProbe = resolve; });
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) {
      return { collections: [{ id: 'teammates', actions: [{ id: BOT_SETTINGS_ACTION_ID }] }] };
    }
    const req = args[0] as { input?: { op?: string } };
    if (req.input?.op === 'caps') {
      capsCalls += 1;
      if (capsCalls === 2) await secondProbe;
      return { result: { ok: true, value: { version: 1, ops: ['caps', 'groupSettings.get', 'groupSettings.set', 'groupSettings.resumeGuests'] } } };
    }
    if (req.input?.op === 'groupSettings.get') {
      settingsReads += 1;
      if (settingsReads === 1) throw new Error('temporary read failure');
      return {
        result: {
          ok: true,
          value: {
            settings: {
              projectMode: 'follow', projectDir: null, modelRoute: null, systemPrompt: '',
              allowGuestMemory: false, whoCanAsk: 'all', trustedMemberIds: [],
              guestPermission: 'chat', idleGuestLimitEnabled: false, idleGuestLimitMax: 5,
            },
            runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: null },
            effectiveProjectDir: null,
            availableProjects: [],
          },
        },
      };
    }
    throw new Error(`unexpected ${channel}`);
  });
  window.electronAPI.deviceLink = { invoke } as unknown as typeof window.electronAPI.deviceLink;
  mocks.deviceList = [{ deviceId: 'win-b', name: 'Studio Win', online: true, remoteControlEnabled: true, isSelf: false }];
  const data = group(true);
  data.members[1]!.homeDeviceId = 'win-b';

  renderAt(data, 'companion:bot');
  const retry = await screen.findByRole('button', { name: 'bots.groupChat.server.settings.botControls.remoteRetry' });
  expect(settingsReads).toBe(1);

  fireEvent.click(retry);
  await screen.findByTestId('remote-group-bot-controls-loading');
  await waitFor(() => expect(capsCalls).toBe(2));
  expect(settingsReads).toBe(1);

  releaseSecondProbe();
  await screen.findByTestId('chat-group-bot-controls');
  await waitFor(() => expect(settingsReads).toBe(2));
  expect(settingsReads).toBe(2);
});
