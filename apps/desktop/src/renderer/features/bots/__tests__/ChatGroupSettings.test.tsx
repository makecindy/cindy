// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, RouterProvider, createMemoryRouter, useLocation } from 'react-router-dom';
import { transferableAbortController } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatGroupSettings } from '../ChatGroupSettings';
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
  deviceList: null as Array<{ deviceId: string; name: string; online?: boolean; isSelf?: boolean }> | null,
  registeredDeviceIds: null as ReadonlySet<string> | null,
  directoryAuthoritative: false,
  ownerGeneration: 1,
}));
const profiles = vi.hoisted(() => ({
  list: [{ id: 'bot', name: 'Partner', status: 'active', sessions: [] as Array<{ id: string }>, capabilities: {}, skills: [] as string[] }],
}));
const translate = (key: string, options?: { name?: string }) =>
  typeof options?.name === 'string' ? `${key}:${options.name}` : key;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: ({ modelId, onModelChange }: { modelId: string; onModelChange?: (id: string) => void }) => (
    <button type="button" data-testid="mock-model-selector" onClick={() => onModelChange?.('gpt-5')}>
      {modelId || 'default-model'}
    </button>
  ),
}));
vi.mock('@/hooks/useModelPickerAgents', () => ({
  useModelPickerAgents: () => ['claude-code', 'codex', 'pi'],
}));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({ t: translate }),
  BotPronounProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [] }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: [], leadAgentDeviceId: null }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.deviceList,
  useAccountRegisteredDeviceIds: () => mocks.directoryAuthoritative ? mocks.registeredDeviceIds : null,
}));
vi.mock('../RemoteBotSettings', () => ({ RemoteBotSettings: () => null }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({ demotedBotIds: [] as string[] }) }));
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
vi.mock('../BotAvatar', () => ({ BotAvatar: () => null }));
vi.mock('../botGroupStore', () => ({ refreshBotGroups: mocks.refresh }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  subscribeDataOwnerGeneration: () => () => {},
  isDataOwnerPushCurrent: () => true,
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: mocks.ownerGeneration }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) => owner.generation === mocks.ownerGeneration,
}));
const key = (name: string) => `bots.groupChat.server.settings.${name}`;
const LEAVE = 'bots.groupChat.lifecycle.leave';
/** A settings row's accessible name is its title followed by its one-line hint. */
const row = (title: string) => screen.getByRole('button', { name: name => name.startsWith(title) });
const queryRow = (title: string) => screen.queryByRole('button', { name: name => name.startsWith(title) });
const field = (name: string) => screen.getByRole('textbox', { name: key(name) }) as HTMLInputElement;
const openMenu = (trigger: HTMLElement) => fireEvent.keyDown(trigger, { key: 'Enter' });

function renderAt(value: BotGroupSummary, page?: string) {
  const entry = `/bots/groups/room?groupSettings=1${page ? `&groupSettingsPage=${encodeURIComponent(page)}` : ''}`;
  const tree = (next: BotGroupSummary) => <MemoryRouter initialEntries={[entry]}><LocationProbe /><ChatGroupSettings group={next} /></MemoryRouter>;
  const view = render(tree(value));
  return { ...view, update: (next: BotGroupSummary) => view.rerender(tree(next)) };
}

// #13603: selecting a folder in server group management keeps the actionable registration error.
it('explains how to select a folder that has not been added as a project', async () => {
  window.electronAPI.dialog = { ...window.electronAPI.dialog, showOpenDirectory: vi.fn().mockResolvedValue({ success: true, path: '/work/site' }) };
  mocks.updateBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'PROJECT_NOT_REGISTERED', message: '' });
  renderAt(group(true), 'manage');
  fireEvent.click(screen.getByRole('button', { name: key('ownFolder') }));
  expect(await screen.findByText('bots.groupChat.settings.projectDirNotRegistered')).toBeTruthy();
});

it('keeps saved fields until a newer snapshot arrives and retries the read without repeating the write', async () => {
  const initial = { ...group(true), topic: 'Old topic', description: 'Old description' };
  const view = renderAt(initial, 'edit');
  fireEvent.change(field('name'), { target: { value: 'Saved name' } });
  fireEvent.change(field('topic'), { target: { value: 'Saved topic' } });
  fireEvent.change(field('description'), { target: { value: 'Saved description' } });
  fireEvent.submit(field('name').closest('form')!);
  // Back on the main page, the saved values show while the server snapshot is on its way.
  expect(await screen.findByText('Saved name')).toBeTruthy();
  expect([screen.getByText('Saved topic'), screen.getByText('Saved description')]).toHaveLength(2);
  expect(mocks.refresh).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: key('edit') }));
  expect([field('name').value, field('topic').value, field('description').value]).toEqual(['Saved name', 'Saved topic', 'Saved description']);
  expect(field('name').disabled).toBe(true);
  // A delayed/failed list read leaves the old projection; retry must not write with its stale CAS.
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
// #6806: the update payload must follow refreshed data only when no draft is pending.
it('uses the latest group revision when saving again after a successful save', async () => {
  const initial = { ...group(true), replyMode: 'mentioned' as const, speakingMode: 'sequential' as const };
  const view = renderAt(initial, 'edit');
  fireEvent.change(field('name'), { target: { value: 'Renamed' } });
  fireEvent.submit(field('name').closest('form')!);
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
  view.update({ ...initial, name: 'Renamed', revision: 2 });
  // Without a topic or description the 群介绍 card offers 添加 instead of 编辑.
  fireEvent.click(await screen.findByRole('button', { name: key('add') }));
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

// Unit regression: original-name pinyin used to miss nicknamed members. Check that
// adding those hits preserves the order of existing name and directory matches.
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

// Unit: Members tab must follow the fixed hierarchy (owner -> admin -> group Cindy -> own buddies ->
// other AI/buddies -> human members) instead of arbitrary server order, and restore it after search.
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

// Unit: the real management page must expose the permission only to managers;
// invitation-menu tests previously covered read-only canInvite, not changing it.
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

// Unit: a group switch flips the moment it is clicked; a refused save flips it back and says why.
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

// Unit: making a member an admin shows the new role at once, until the member list carries it.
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
// Component: a human member edits a personal preference, independently of the
// manager form. Confirmed props win; failed/in-flight writes never pretend to save.
it('lets an ordinary member move their group Cindy to a named computer', async () => {
  const initial = { ...group(), assistantDeviceId: 'mac', assistantComputers: [{ id: 'mac', name: 'Studio' }, { id: 'win', name: 'Windows' }] };
  const { rerender } = render(<MemoryRouter><ChatGroupSettings group={initial} /></MemoryRouter>);
  const picker = () => screen.getByRole('combobox', { name: key('assistantComputer') });
  expect(picker().textContent).toContain('Studio');
  fireEvent.click(picker());
  fireEvent.click(screen.getByRole('option', { name: 'Windows' }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'assistantDevice', deviceId: 'win' } }));
  rerender(<MemoryRouter><ChatGroupSettings group={{ ...initial, assistantDeviceId: 'win' }} /></MemoryRouter>);
  expect(picker().textContent).toContain('Windows');
});

// Component: both the composer waiting card and group settings share directory name resolution,
// stale device filtering, online/self sorting, and the self badge ("本机").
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
    // Defaults to this computer (sorted first) with the self badge.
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

// PR #15182: a partial refresh can omit a newly available computer even after a full load.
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
  fireEvent.click(screen.getByRole('combobox', { name: label }));
  fireEvent.click(screen.getByRole('option', { name: key('notifications.mentions') }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'notifications', mode: 'mentions' } }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
  rerender(<MemoryRouter><ChatGroupSettings group={{ ...initial, notificationMode: 'mentions' }} /></MemoryRouter>);
  expect(screen.getByRole('combobox', { name: label }).textContent).toContain(key('notifications.mentions'));
});
// Unit regression for #13029: the displayed group default is not a personal choice.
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
// The choice shows the moment it is made; a rejected save returns to the confirmed value and says so.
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

it('guides a sole owner to archive and removes that group from the pinned list', async () => {
  expect(writePinnedBotGroups('owner', { room: 10, other: 20 })).toBe(true);
  const alone = group();
  alone.members = [{ ...alone.members[0]!, role: 'owner' }];
  const view = renderAt(alone);
  expect(queryRow(LEAVE)).toBeNull();
  expect(screen.queryByText(key('leaveBlocked'))).toBeNull();
  expect(screen.getByText(key('soleOwnerHint'))).toBeTruthy();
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
// The actual dialog is covered by ProfileEditDialog.avatarCrop.test.tsx.
// Here the real group settings must supply a group destination, never account editing.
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
// A member keeps their own profile, but group defaults and another owner's teammate are not theirs to change.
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
// Unit: real companion page, ordinary member + owned companion. Existing tests covered grants
// and manager removal only; this checks cancellation, failed retry, and active-request confirmation.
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
// Unit: the real settings UI previously offered every non-owner as a recipient.
// Human-owner rule (2026-10-28): a bot member must have no transfer action;
// a human member must still be transferable through the confirmation and IPC.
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

// bot-group-chat.md §4.0 (2026-10-23): single-speaker groups keep 「只有被 @ 的回答」 and the
// 分工 settings (organizer, project folder); only the speaking mode no longer applies.
// 群管理 applies a new reply mode at once with the live name and revision, not a separate save.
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

// bot-group-chat.md §7.5: the group's repository is saved with the group; a pasted URL is reduced to owner/name.
it('saves the group repository from the project section', async () => {
  renderAt({ ...group(true), supportsGroupProject: true, project: null }, 'manage');
  const input = screen.getByRole('textbox', { name: key('githubRepo') });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: 'https://github.com/makecindy/cindy.git' } });
  fireEvent.blur(input);
  await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'room', repository: 'makecindy/cindy' }));
  // A GitLab link where the server keeps GitHub only, or no repository at all, is not saved.
  for (const value of ['not a repo', 'https://gitlab.example.com/platform/cindy']) {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
  }
  expect(mocks.updateBotGroup).toHaveBeenCalledOnce();
});

// 2026-11-14 request: where the server keeps any git host, a GitLab (a company's own too) or CNB link
// is saved in its plain host/path form.
it('saves a GitLab or CNB repository link where the server keeps any git host', async () => {
  renderAt({ ...group(true), supportsGroupProject: true, supportsGroupProjectGit: true, project: null }, 'manage');
  const input = screen.getByRole('textbox', { name: key('repository') });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: 'https://gitlab.example.com/platform/cindy.git' } });
  fireEvent.blur(input);
  await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'room', repository: 'gitlab.example.com/platform/cindy' }));
  expect((input as HTMLInputElement).value).toBe('gitlab.example.com/platform/cindy');
});

// bot-group-chat.md「群里的 Cindy」(2026-11-12, replaces the 2026-11-11 「负责人回答」 layout): a server
// with the group's own Cindy has its switch in group management, saved with the group; while it is on,
// 「大家都可以接话」 means Cindy answers and says so. Switched off, or on an older server, the rows read as
// before. The organizer stays under 分工 either way and never offers the group's Cindy.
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

it('does not offer leaving when this account owns every group owner, including its companion', () => {
  renderAt(group(true));
  expect(queryRow(LEAVE)).toBeNull();
  expect(screen.getByText(key('leaveBlocked'))).toBeTruthy();
  expect(row(key('manage'))).toBeTruthy();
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

it('confirms irreversible dissolution separately from archive and refreshes after success', async () => {
  renderAt({ ...group(true), supportsDissolve: true, supportsListRemoval: true }, 'manage');
  fireEvent.click(row('bots.groupChat.lifecycle.dissolve'));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'room', action: { type: 'dissolve', expectedRevision: 1 } }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: 'bots.groupChat.lifecycle.dissolveNote', confirmVariant: 'destructive' }));
});
it('disables unsupported lifecycle actions and terminal edits without offering unarchive', async () => {
  const view = renderAt(group(true), 'manage');
  expect((row('bots.groupChat.lifecycle.dissolve') as HTMLButtonElement).disabled).toBe(true);
  view.unmount();
  const settled = renderAt(group(true));
  expect((row('bots.groupChat.lifecycle.hide') as HTMLButtonElement).disabled).toBe(true);
  settled.update({ ...group(true), archived: true, dissolvedAt: '2026-10-15', supportsListRemoval: true });
  expect(queryRow(key('manage'))).toBeNull();
  expect(queryRow(key('unarchive'))).toBeNull();
  expect(queryRow('My name')).toBeNull();
  expect((row('bots.groupChat.lifecycle.hide') as HTMLButtonElement).disabled).toBe(false);
});
it('does not refresh or remove the list on failed personal removal', async () => {
  mocks.manage.mockResolvedValue({ ok: false, errorCode: 'REVISION_CONFLICT' });
  renderAt({ ...group(), supportsListRemoval: true });
  fireEvent.click(row('bots.groupChat.lifecycle.hide'));
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(mocks.refresh).not.toHaveBeenCalled();
});

// 测试价值
// - 生产入口与可观察结果：群设置首页的「邀请」下拉（与群头同一个组件）。成员看到同样两项；
//   「邀请朋友」在没有 canInvite 时灰色并写明原因，「邀请伙伴」列出还没进群的自己的伙伴，
//   点一下用服务端 invite 动作加入并提示。
// - Bug／规则依据：2026-10-30 群设置重设计定稿——每个群一个通用、人人一样的邀请入口；
//   旧版只有群主/管理员在群头看到链接按钮，成员带伙伴进群藏在成员列表底部的下拉里。
// - 现有覆盖缺口：此前没有用例覆盖成员视角的邀请入口与带伙伴进群。
// - 最小失败输入：普通成员，账号有一位已在群里的伙伴和一位不在群里的伙伴。
// - tier：unit。真实组件加 Radix 菜单与虚拟列表，不启动 Electron。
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

// 测试价值
// - 生产入口与可观察结果：群设置里真实的「工具与授权设置」按钮，以及 BotSettingsDrawer 的关闭按钮。
//   打开后应看到所选伙伴的能力页，路由仍是原群；关闭后群聊页还在。
// - Bug／规则依据：#6809。修前该按钮会进入 /bots/<id> 私聊，关闭只去掉设置参数。
// - 现有覆盖缺口：本组用例只断言按钮是否出现；抽屉用例只覆盖私聊路由上的开关。
// - 最小失败输入：群里两位已拥有且在本机名单中的伙伴，从后者在本群的权限页打开。
// - tier：unit。真实组件加 React Router，不启动 Electron。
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

// Unit: members tab allows left-click on avatar/name and right-click on any active non-self
// member to @-mention them while keeping the trailing ⋯ management button scoped to managers.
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
  // Non-manager still sees no trailing ⋯ button for Lin, keeping the member management contract.
  expect(membersSection.queryByTestId('chat-group-member-menu')).toBeNull();
  // Left-click Lin's name button invokes onMention directly.
  const mentionButtons = membersSection.getAllByRole('button', { name: 'bots.groupChat.mention.memberAction:Lin' });
  expect(mentionButtons).toHaveLength(2); // avatar + name
  fireEvent.click(mentionButtons[1]!);
  expect(onMention).toHaveBeenCalledWith(expect.objectContaining({ botId: 'lin' }));
  // Self and paused members are not left-click mentionable.
  expect(membersSection.queryByRole('button', { name: 'bots.groupChat.mention.memberAction:My name' })).toBeNull();
  expect(membersSection.queryByRole('button', { name: 'bots.groupChat.mention.memberAction:Sleepy' })).toBeNull();
  // Right-clicking Lin's row opens a context menu with @ Lin.
  fireEvent.contextMenu(screen.getByText('Lin'), { clientX: 100, clientY: 120 });
  const mentionItem = await screen.findByRole('menuitem', { name: 'bots.groupChat.mention.memberAction:Lin' });
  fireEvent.click(mentionItem);
  expect(onMention).toHaveBeenCalledTimes(2);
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

  // Paused banner appears and resumes guest replies
  const resumeBtn = await screen.findByRole('button', { name: bc('idleLimit.resume') }) as HTMLButtonElement;
  await waitFor(() => expect(resumeBtn.disabled).toBe(false));
  fireEvent.click(resumeBtn);
  await waitFor(() => expect(mocks.groupBotSettingsResume).toHaveBeenCalledWith({ groupId: data.id, botId: 'bot' }));

  // Expanding and saving Group System Prompt persists local settings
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

  // Selecting read-only-project tier syncs server botAccess to 'tools' and saves local guestPermission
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

// The confirmation dialog lives outside the account boundary: confirming it after an account
// switch must not write the previous account's group permission under the next account.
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
