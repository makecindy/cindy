// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const mocks = vi.hoisted(() => ({
  profiles: [] as unknown[], remoteBots: [] as unknown[],
  cloud: { enabled: false, selfDeviceId: 'desk-a' as string | null, humanActorId: null as string | null, actors: [] as Array<{ id: string; externalId: string; name: string; avatar: string | null; homeDeviceId: string | null }>, demotedBotIds: [] as string[] },
  groups: [] as unknown[], navigate: vi.fn(), refresh: vi.fn(),
  ownedBots: vi.fn(), manage: vi.fn(), success: vi.fn(), error: vi.fn(), createDialog: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: object) => values ? `${key}:${JSON.stringify(values)}` : key }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('../botStore', () => ({ useBotProfiles: () => mocks.profiles }));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => mocks.remoteBots }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => mocks.cloud }));
vi.mock('../botGroupStore', () => ({ useBotGroupList: () => ({ groups: mocks.groups, loaded: true }), refreshBotGroups: mocks.refresh }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock('../BotGroupCreateDialog', async importOriginal => ({
  ...await importOriginal<typeof import('../BotGroupCreateDialog')>(),
  BotGroupCreateDialog: (props: { privateChatBotId?: string; onCreated: (id: string) => void }) => {
    mocks.createDialog(props.privateChatBotId);
    return <div role="dialog"><button type="button" onClick={() => props.onCreated('new-room')}>create</button></div>;
  },
}));

const { BotAddToGroupMenu } = await import('../BotAddToGroupMenu');
const k = (name: string) => `bots.groupChat.addFromChat.${name}`;
const teammate = (overrides = {}) => ({ id: 'bot-1', name: '小可', status: 'active', enabled: true, avatar: '', avatarColor: 'violet', createdAt: 1, sessions: [], ...overrides });
const group = (id: string, name: string, overrides = {}) => ({ id, name, serverBacked: true, archived: false, members: [], replyMode: 'all', speakingMode: 'auto', organizerBotId: null, ...overrides });
const trigger = `${k('triggerFor')}:${JSON.stringify({ name: '小可' })}`;
const openMenu = () => fireEvent.keyDown(screen.getByRole('button', { name: trigger }), { key: 'Enter' });
const openExisting = () => fireEvent.keyDown(screen.getByRole('menuitem', { name: k('existingGroup') }), { key: 'ArrowRight' });

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
  mocks.profiles = [teammate()];
  mocks.remoteBots = [];
  mocks.cloud = { enabled: false, selfDeviceId: 'desk-a', humanActorId: null, actors: [], demotedBotIds: [] };
  mocks.groups = [
    group('room-a', '产品组'),
    group('room-member', '已在群', { members: [{ botId: 'bot-1', name: '小可', avatar: '', avatarColor: 'violet', status: 'active' }] }),
    group('room-archived', '已归档', { archived: true }),
    group('room-local', '旧本地群', { serverBacked: false }),
  ];
  mocks.ownedBots.mockResolvedValue({ ok: true, bots: [{ actorId: 'actor-1', botId: 'bot-1', name: '小可' }] });
  mocks.manage.mockResolvedValue({ ok: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { chatServer: { ownedBots: mocks.ownedBots, manage: mocks.manage } } } });
});
afterEach(cleanup);

it.each([
  ['paused', { status: 'paused' }],
  ['turned off', { enabled: false }],
  ['archived', { status: 'archived' }],
])('offers no entry for a %s teammate', (_label, overrides) => {
  mocks.profiles = [teammate(overrides)];
  render(<BotAddToGroupMenu botId="bot-1" />);
  expect(screen.queryByRole('button', { name: /triggerFor/ })).toBeNull();
});

it('offers no entry for a teammate that is not on this computer', () => {
  render(<BotAddToGroupMenu botId="remote-bot" />);
  expect(screen.queryByRole('button', { name: /triggerFor/ })).toBeNull();
});

it('keeps the menu selection signal on its tooltip trigger until closed', async () => {
  render(<BotAddToGroupMenu botId="bot-1" />);
  const button = screen.getByRole('button', { name: trigger });
  expect(button.getAttribute('data-state')).toBe('closed');
  openMenu();
  const menu = await screen.findByRole('menu');
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.getAttribute('data-state')).toBe('open');
  fireEvent.keyDown(menu, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(button.getAttribute('data-state')).toBe('closed');
});

it('starts a new group with this teammate fixed and opens it', () => {
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu();
  expect(mocks.refresh).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('menuitem', { name: k('newGroup') }));
  expect(mocks.createDialog).toHaveBeenCalledWith('bot-1');
  fireEvent.click(screen.getByRole('button', { name: 'create' }));
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/new-room', { state: { createdGroupInvite: 'new-room' } });
  expect(mocks.manage).not.toHaveBeenCalled();
});

it('lists only shared groups the teammate can still join and adds it through the member invitation', async () => {
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu(); openExisting();
  const items = (await screen.findAllByRole('menuitem')).map(item => item.textContent);
  expect(items).toContain('产品组');
  for (const hidden of ['已在群', '已归档', '旧本地群']) expect(items).not.toContain(hidden);
  expect(screen.getByText(`${k('addTo')}:${JSON.stringify({ name: '小可' })}`)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: '产品组' })); });
  expect(mocks.manage).toHaveBeenCalledExactlyOnceWith({ groupId: 'room-a', action: { type: 'member', actorId: 'actor-1', action: 'invite' } });
  expect(mocks.refresh).toHaveBeenCalled();
  expect(mocks.success).toHaveBeenCalledWith(`${k('added')}:${JSON.stringify({ name: '小可', group: '产品组' })}`, expect.objectContaining({ action: expect.any(Object) }));
  mocks.success.mock.calls[0][1].action.onClick();
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/room-a');
});

it('ignores the success toast’s open action once the account has changed', async () => {
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu(); openExisting();
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: '产品组' })); });
  const { onClick } = mocks.success.mock.calls[0][1].action;
  setDataOwnerGeneration('owner-b');
  onClick();
  expect(mocks.navigate).not.toHaveBeenCalled();
});

it('hides the existing-group choice when there is nowhere left to add the teammate', () => {
  mocks.groups = [mocks.groups[1]];
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu();
  expect(screen.getByRole('menuitem', { name: k('newGroup') })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: k('existingGroup') })).toBeNull();
});

it.each([
  ['FORBIDDEN', 'bots.groupChat.server.notAllowed'],
  ['ROLE_REQUIRED', 'bots.groupChat.server.notAllowed'],
  ['REQUEST_TIMEOUT', 'bots.groupChat.server.requestFailed'],
])('explains a refused addition (%s) without claiming success', async (errorCode, message) => {
  mocks.manage.mockResolvedValue({ ok: false, errorCode });
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu(); openExisting();
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: '产品组' })); });
  expect(mocks.error).toHaveBeenCalledWith(message);
  expect(mocks.success).not.toHaveBeenCalled();
});

it('says the teammate is unavailable when Chat Server has no identity for it, without inviting anyone else', async () => {
  mocks.ownedBots.mockResolvedValue({ ok: true, bots: [{ actorId: 'actor-2', botId: 'bot-2', name: 'Other' }] });
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu(); openExisting();
  await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: '产品组' })); });
  expect(mocks.manage).not.toHaveBeenCalled();
  expect(mocks.error).toHaveBeenCalledWith(`${k('unavailable')}:${JSON.stringify({ name: '小可' })}`);
});

it('does not reopen the menu or add again while an addition is pending', async () => {
  let finish!: (value: unknown) => void;
  mocks.manage.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu(); openExisting();
  fireEvent.click(await screen.findByRole('menuitem', { name: '产品组' }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledTimes(1));
  openMenu();
  expect(screen.queryByRole('menuitem')).toBeNull();
  await act(async () => finish({ ok: true }));
  expect(mocks.manage).toHaveBeenCalledTimes(1);
  expect(mocks.success.mock.calls[0][1].duration).toBeGreaterThanOrEqual(5000);
  openMenu();
  expect(screen.getByRole('menuitem', { name: k('newGroup') })).toBeTruthy();
});

it('drops the result of an addition that finished after the account changed', async () => {
  let finish!: (value: unknown) => void;
  mocks.manage.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<BotAddToGroupMenu botId="bot-1" />);
  openMenu(); openExisting();
  fireEvent.click(await screen.findByRole('menuitem', { name: '产品组' }));
  await waitFor(() => expect(mocks.manage).toHaveBeenCalled());
  setDataOwnerGeneration('owner-b');
  await act(async () => finish({ ok: true }));
  expect(mocks.success).not.toHaveBeenCalled();
  expect(mocks.error).not.toHaveBeenCalled();
});

it('allows an active online remote cloud buddy to create a group and join eligible shared groups', async () => {
  mocks.remoteBots = [{ id: 'bot-r', deviceId: 'desk-b', deviceName: 'Desk B', name: '云伙伴', status: 'active', online: true }];
  mocks.cloud = {
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    demotedBotIds: [],
    actors: [{ id: 'actor-r', externalId: 'bot-r', name: '云伙伴', avatar: null, homeDeviceId: 'desk-b' }],
  };
  mocks.groups = [
    group('room-open', '跨端群'),
    group('room-already', '已在群', { members: [{ botId: 'other-id', actorId: 'actor-r', name: '云伙伴', avatar: '', avatarColor: 'violet', status: 'active' }] }),
  ];
  mocks.ownedBots.mockResolvedValue({ ok: true, bots: [{ actorId: 'actor-r', botId: 'bot-r', name: '云伙伴', homeDeviceId: 'desk-b' }] });
  render(<BotAddToGroupMenu botId="bot-r" deviceId="desk-b" botName="云伙伴" />);
  const remoteTrigger = `${k('triggerFor')}:${JSON.stringify({ name: '云伙伴' })}`;
  fireEvent.keyDown(screen.getByRole('button', { name: remoteTrigger }), { key: 'Enter' });
  openExisting();
  const items = (await screen.findAllByRole('menuitem')).map(item => item.textContent);
  expect(items).toContain('跨端群');
  expect(items).not.toContain('已在群');
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: '跨端群' })); });
  expect(mocks.manage).toHaveBeenCalledExactlyOnceWith({ groupId: 'room-open', action: { type: 'member', actorId: 'actor-r', action: 'invite' } });
});

it('allows an offline cloud buddy to start a new group without migrating its home computer', () => {
  mocks.cloud = {
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    demotedBotIds: [],
    actors: [{ id: 'actor-off', externalId: 'bot-off', name: '离线伙伴', avatar: null, homeDeviceId: 'desk-b' }],
  };
  render(<BotAddToGroupMenu botId="bot-off" deviceId="desk-b" botName="离线伙伴" />);
  const offlineTrigger = `${k('triggerFor')}:${JSON.stringify({ name: '离线伙伴' })}`;
  fireEvent.keyDown(screen.getByRole('button', { name: offlineTrigger }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: k('newGroup') }));
  expect(mocks.createDialog).toHaveBeenCalledWith('bot-off');
});

it.each(['paused', 'archived', 'deleting'] as const)('hides add-to-group for a %s remote buddy', (status) => {
  mocks.remoteBots = [{ id: 'bot-r', deviceId: 'desk-b', deviceName: 'Desk B', name: '云伙伴', status, online: true }];
  mocks.cloud = {
    enabled: true,
    selfDeviceId: 'desk-a',
    humanActorId: 'human-1',
    demotedBotIds: [],
    actors: [{ id: 'actor-r', externalId: 'bot-r', name: '云伙伴', avatar: null, homeDeviceId: 'desk-b' }],
  };
  render(<BotAddToGroupMenu botId="bot-r" deviceId="desk-b" botName="云伙伴" />);
  expect(screen.queryByRole('button', { name: /triggerFor/ })).toBeNull();
});

it('hides add-to-group for a remote buddy that is not synced to cloud or is disabled', () => {
  mocks.remoteBots = [{ id: 'bot-local-only', deviceId: 'desk-b', deviceName: 'Desk B', name: '仅本地', status: 'active', online: true }];
  mocks.cloud = { enabled: true, selfDeviceId: 'desk-a', humanActorId: 'human-1', demotedBotIds: [], actors: [] };
  render(<BotAddToGroupMenu botId="bot-local-only" deviceId="desk-b" botName="仅本地" />);
  expect(screen.queryByRole('button', { name: /triggerFor/ })).toBeNull();
});
