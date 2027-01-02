// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ImChatSettingsList, ImChatSettingsView } from '../../../../shared/imChatSettings';

const state = vi.hoisted(() => ({
  confirm: vi.fn(),
  list: vi.fn(),
  set: vi.fn(),
  resume: vi.fn(),
  defaultsGet: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, opts?: { name?: string; count?: number; total?: number }) =>
    opts?.name ? `${key}:${opts.name}` : opts?.count !== undefined ? `${key}:${opts.count}`
      : opts?.total !== undefined ? `${key}:${opts.total}` : key;
  return { useTranslation: () => ({ t, i18n: { exists: () => true } }) };
});
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['claude-code', 'codex', 'pi'] }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: [] }) }));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroups: () => ({ config: { routes: [], defaultRouteId: null } }),
  previewModelGroup: vi.fn(),
}));
vi.mock('../useSettingsPluginEngines', () => ({
  useSettingsPluginEngines: () => ({
    engines: [
      {
        key: 'cindy-antigravity:antigravity',
        providerId: 'acp-plugin:cindy-antigravity:antigravity',
        ghostId: 'cindy-antigravity',
        harnessId: 'antigravity',
        name: 'Antigravity',
        availability: { state: 'available' },
        models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'high'] }],
        permissionModes: [
          { id: 'ask', displayName: 'Default permissions' },
          { id: 'bypassPermissions', displayName: 'Full access' },
        ],
      },
    ],
    readCatalogue: vi.fn(),
    hasSources: true,
  }),
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: ({ modelId, effort, onEffortChange, pluginEngines, fallbackOption }: {
    modelId: string;
    effort: string;
    fallbackOption?: { active: boolean; label: string; onSelect: () => unknown };
    onEffortChange: (effort: string) => void;
    pluginEngines?: {
      active: { providerId: string; modelId: string; effort?: string } | null;
      onSelect: (selection: { providerId: string; modelId: string; effort?: string; deviceId?: string }) => void;
    };
  }) => (
    <>
      <span data-testid="model-trigger">{`${modelId}|${effort}`}</span>
      <button data-testid="model-follow" data-active={String(fallbackOption?.active)}
        onClick={() => void fallbackOption?.onSelect()}>{fallbackOption?.label}</button>
      <span data-testid="plugin-engine-active">
        {pluginEngines?.active ? `${pluginEngines.active.providerId}|${pluginEngines.active.modelId}|${pluginEngines.active.effort ?? ''}` : 'none'}
      </span>
      <button type="button" onClick={() => onEffortChange('low')}>pick-low-effort</button>
      {pluginEngines && (
        <button
          type="button"
          onClick={() => pluginEngines.onSelect({
            providerId: 'acp-plugin:cindy-antigravity:antigravity',
            modelId: 'gemini-3-pro',
          })}
        >
          pick-antigravity
        </button>
      )}
    </>
  ),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { ImChatSettingsCard } from '../ImChatSettingsSection';
import { ImPersonalBotLayout } from '../ImBotPageParts';

const FOLLOWING: ImChatSettingsView = {
  chatId: 'oc_group1',
  kind: 'group',
  name: '项目群',
  avatarUrl: 'https://s1-imfile.feishucdn.com/avatar-1',
  project: null,
  route: null,
  permissionMode: null,
  members: false,
  membersPaused: false,
  memberLimit: 10,
};

function listOf(chats: ImChatSettingsView[]): ImChatSettingsList {
  return { channel: 'feishu', connected: true, source: 'remote', listError: null, chats, projects: [], channelProject: null };
}

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  state.list.mockResolvedValue(listOf([FOLLOWING]));
  state.defaultsGet.mockResolvedValue({
    agentKind: 'codex',
    groupPermissionMode: 'auto',
    permissionMode: 'auto',
    agents: {
      'claude-code': { providerId: null, model: 'claude-opus-4-8', effort: 'high' },
      codex: { providerId: 'openai', model: 'gpt-6.2-sol', effort: 'high' },
      pi: { providerId: null, model: 'claude-sonnet-5', effort: 'high' },
    },
  });
  state.set.mockImplementation(async (_channel: string, chatId: string, patch: Record<string, unknown>) => ({
    ...FOLLOWING,
    chatId,
    avatarUrl: null,
    route: (patch.route as ImChatSettingsView['route']) ?? null,
    permissionMode: (patch.permissionMode as ImChatSettingsView['permissionMode']) ?? null,
    receiveTopicVideos: patch.receiveTopicVideos === true,
    members: patch.members === true,
  }));
  state.resume.mockImplementation(async (_channel: string, chatId: string) => ({ ...FOLLOWING, chatId, members: true }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        imChatSettingsList: state.list,
        imChatSettingsSet: state.set,
        imChatSettingsResumeMembers: state.resume,
        imDefaultSettingsGet: state.defaultsGet,
      },
    },
  });
});
afterEach(cleanup);

async function expandCard(channel: 'feishu' | 'telegram' = 'feishu') {
  render(<ImChatSettingsCard channel={channel} />);
  await screen.findByRole('group', { name: 'settings.imBot.rows.chats' });
}

async function openGroup(channel: 'feishu' | 'telegram' = 'feishu') {
  await expandCard(channel);
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:项目群' }));
  return screen.findByRole('combobox', { name: 'settings.imBot.chats.permission.label' });
}

async function pick(combobox: HTMLElement, label: string | RegExp) {
  fireEvent.keyDown(combobox, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

it('交给伙伴时复用完整按群与私聊设置（项目、模型、权限、成员授权）', async () => {
  state.list.mockResolvedValue({
    ...listOf([
      { ...FOLLOWING, chatId: '@dm', kind: 'dm', name: null },
      FOLLOWING,
    ]),
    companionDefaults: {
      botId: 'companion-a',
      name: '小美',
      route: { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', agentDeviceId: null, effort: 'high' },
      permissionMode: 'auto',
    },
  });
  render(<ImPersonalBotLayout id="test" toCompanion receive={null} defaults={<div>默认模型</div>}
    chats={<ImChatSettingsCard channel="feishu" companionId="companion-a" />} connection={null} />);
  expect(await screen.findByText('settings.imBot.sections.chats')).toBeTruthy();
  expect(screen.queryByText('默认模型')).toBeNull();
  expect(screen.getByText('settings.imBot.chats.dm.name')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:settings.imBot.chats.dm.name' }));
  expect(screen.queryByRole('combobox', { name: 'settings.imBot.chats.project.label' })).toBeNull();
  expect(await screen.findByTestId('model-trigger')).toBeTruthy();

  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:项目群' }));
  const groupEditor = await waitFor(() => {
    const el = document.querySelector('[data-im-chat-editor="oc_group1"]') as HTMLElement | null;
    expect(el).not.toBeNull();
    return el!;
  });
  expect(await within(groupEditor).findByRole('combobox', { name: 'settings.imBot.chats.project.label' })).toBeTruthy();
  expect(within(groupEditor).getByTestId('model-trigger')).toBeTruthy();
  await pick(within(groupEditor).getByRole('combobox', { name: 'settings.imBot.chats.permission.label' }),
    'newChat.permissionSelector.modes.codex.ask.label');
  await waitFor(() => expect(state.set).toHaveBeenCalledWith('feishu', 'oc_group1', { permissionMode: 'ask' }, '项目群'));
  fireEvent.click(within(groupEditor).getByRole('checkbox', { name: /settings\.imBot\.chats\.members\.label/ }));
  await waitFor(() => expect(state.set).toHaveBeenCalledWith('feishu', 'oc_group1', { members: true }, '项目群'));
});

it('伙伴群只改推理强度时不固定继承的路由或项目模型', async () => {
  const route = { agentKind: 'codex', model: 'live', providerId: 'openai', agentDeviceId: null, effort: 'high', modelGroup: 'current' } as const;
  state.list.mockResolvedValue({
    ...listOf([{ ...FOLLOWING, project: { name: 'demo', token: 'a', available: true, config: {
      route: { ...route, model: 'project-model' }, permissionMode: null,
    } } }]),
    companionDefaults: { botId: 'bot', name: '伙伴', route, permissionMode: 'auto' },
  });
  render(<ImChatSettingsCard channel="feishu" companionId="bot" />);
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:项目群' }));
  expect((await screen.findByTestId('model-trigger')).textContent).toBe('live|high');
  fireEvent.click(await screen.findByRole('button', { name: 'pick-low-effort' }));
  await waitFor(() => expect(state.set).toHaveBeenCalledExactlyOnceWith(
    'feishu', 'oc_group1', { route: null, inheritedEffort: 'low' }, '项目群',
  ));
});

it('群成员权限两档单选：放开同我权限需二次确认，完全访问时展示明确警告，切回默认直接生效', async () => {
  let currentChat: ImChatSettingsView = {
    ...FOLLOWING,
    permissionMode: 'bypassPermissions',
    members: true,
    memberPermission: 'default',
  };
  state.list.mockImplementation(async () => listOf([currentChat]));
  state.set.mockImplementation(async (_ch: string, _chatId: string, patch: Record<string, unknown>) => {
    currentChat = {
      ...currentChat,
      ...(patch.memberPermission ? { memberPermission: patch.memberPermission as ImChatSettingsView['memberPermission'] } : {}),
    };
    return currentChat;
  });
  await openGroup();

  const defaultRadio = screen.getByRole('radio', { name: /settings\.imBot\.chats\.members\.permission\.default\.title/ });
  const allRadio = screen.getByRole('radio', { name: /settings\.imBot\.chats\.members\.permission\.all\.title/ });
  expect(defaultRadio.getAttribute('aria-checked')).toBe('true');
  expect(allRadio.getAttribute('aria-checked')).toBe('false');

  state.confirm.mockResolvedValueOnce(false);
  fireEvent.click(allRadio);
  await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
  expect(state.confirm.mock.calls[0]![0]).toMatchObject({
    title: 'settings.imBot.chats.members.permission.allConfirm.bypassTitle:项目群',
    description: 'settings.imBot.chats.members.permission.allConfirm.bypassDescription',
    confirmVariant: 'destructive',
  });
  expect(state.set).not.toHaveBeenCalled();

  state.confirm.mockResolvedValueOnce(true);
  fireEvent.click(allRadio);
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledWith('feishu', 'oc_group1', { memberPermission: 'all' }, '项目群'),
  );
  expect(await screen.findByText('settings.imBot.chats.members.permission.allBypassWarning')).toBeTruthy();
  expect(screen.getByText(/settings\.imBot\.chats\.members\.allChip/)).toBeTruthy();

  fireEvent.click(defaultRadio);
  await waitFor(() =>
    expect(state.set).toHaveBeenLastCalledWith('feishu', 'oc_group1', { memberPermission: 'default' }, '项目群'),
  );
  expect(state.confirm).toHaveBeenCalledTimes(2);
});

it('嵌入伙伴弹窗模式透传 connectionId、modal-nested 确认层与 Telegram 群触发方式', async () => {
  let currentChat: ImChatSettingsView = {
    ...FOLLOWING,
    chatId: '-1001',
    name: '产品群',
    members: true,
    memberPermission: 'default',
    groupActivation: 'mention',
  };
  state.list.mockImplementation(async () => ({
    ...listOf([currentChat]),
    channel: 'telegram',
    companionDefaults: {
      botId: 'companion-a',
      name: '小美',
      route: { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', agentDeviceId: null, effort: 'high' },
      permissionMode: 'auto',
    },
  }));
  state.set.mockImplementation(async (_ch: string, _chatId: string, patch: Record<string, unknown>) => {
    currentChat = {
      ...currentChat,
      ...(patch.groupActivation ? { groupActivation: patch.groupActivation as ImChatSettingsView['groupActivation'] } : {}),
      ...(patch.memberPermission ? { memberPermission: patch.memberPermission as ImChatSettingsView['memberPermission'] } : {}),
    };
    return currentChat;
  });
  render(
    <ImChatSettingsCard
      channel="telegram"
      companionId="companion-a"
      connectionId="conn-tg-1"
      variant="embedded"
      confirmLayer="modal-nested"
    />,
  );
  await waitFor(() => expect(state.list).toHaveBeenCalledWith('telegram', { refresh: false, connectionId: 'conn-tg-1' }));
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:产品群' }));
  fireEvent.click(await screen.findByRole('radio', { name: 'settings.imBot.chats.groupActivation.always' }));
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledWith('telegram', '-1001', { groupActivation: 'always' }, '产品群', 'conn-tg-1'),
  );
  state.confirm.mockResolvedValueOnce(true);
  fireEvent.click(screen.getByRole('radio', { name: /settings\.imBot\.chats\.members\.permission\.all\.title/ }));
  await waitFor(() =>
    expect(state.confirm).toHaveBeenCalledWith(expect.objectContaining({ layer: 'modal-nested' })),
  );
  await waitFor(() =>
    expect(state.set).toHaveBeenLastCalledWith('telegram', '-1001', { memberPermission: 'all' }, '产品群', 'conn-tg-1'),
  );
});

it('改成完全访问前点名这个群确认, 取消不保存, 确认后保存并在行上写明', async () => {
  const permission = await openGroup();

  state.confirm.mockResolvedValueOnce(false);
  await pick(permission, /bypassPermissions/);
  await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
  expect(state.confirm.mock.calls[0]![0]).toMatchObject({
    title: 'settings.imBot.chats.fullAccessConfirm.title:项目群',
    confirmVariant: 'destructive',
  });
  expect(state.set).not.toHaveBeenCalled();

  state.confirm.mockResolvedValueOnce(true);
  await pick(permission, /bypassPermissions/);
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { permissionMode: 'bypassPermissions' }, '项目群'),
  );
  expect(await screen.findByText('settings.imBot.chats.statusCustom')).toBeTruthy();
  expect(document.querySelector('img')?.getAttribute('src')).toBe(FOLLOWING.avatarUrl);
});

it('收紧的档位直接保存; 选「跟随」清掉覆写, 跟随的档位更宽时先确认', async () => {
  state.list.mockResolvedValue(listOf([{ ...FOLLOWING, permissionMode: 'bypassPermissions' }]));
  const permission = await openGroup();

  await pick(permission, /permissionSelector\.modes\.codex\.ask/);
  await waitFor(() => expect(state.set).toHaveBeenCalledWith('feishu', 'oc_group1', { permissionMode: 'ask' }, '项目群'));
  expect(state.confirm).not.toHaveBeenCalled();

  state.confirm.mockResolvedValueOnce(true);
  await pick(permission, 'settings.imBot.chats.permission.followWith');
  await waitFor(() => expect(state.set).toHaveBeenLastCalledWith('feishu', 'oc_group1', { permissionMode: null }, '项目群'));
  expect(state.confirm).toHaveBeenCalledTimes(1);
});

it('跟随时显示继承的模型与推理强度; 只改推理强度就存成这个群的模型设置, 之后可从首行改回跟随', async () => {
  await openGroup();
  expect(screen.getByTestId('model-trigger').textContent).toBe('gpt-6.2-sol|high');
  expect(screen.getByTestId('model-follow').getAttribute('data-active')).toBe('true');

  fireEvent.click(screen.getByRole('button', { name: 'pick-low-effort' }));
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledExactlyOnceWith(
      'feishu',
      'oc_group1',
      { route: { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: 'openai', agentDeviceId: null, effort: 'low' } },
      '项目群',
    ),
  );
  fireEvent.click(screen.getByTestId('model-follow'));
  await waitFor(() => expect(state.set).toHaveBeenLastCalledWith('feishu', 'oc_group1', { route: null }, '项目群'));
});

it('单独设置过的群排在前面; 不搜索时先显示 20 个, 搜索时全部可找', async () => {
  const following = Array.from({ length: 21 }, (_, index) => ({
    ...FOLLOWING,
    chatId: `oc_follow${index}`,
    name: `跟随群${index}`,
    avatarUrl: null,
  }));
  state.list.mockResolvedValue(
    listOf([...following, { ...FOLLOWING, chatId: 'oc_custom', name: '单独群', permissionMode: 'bypassPermissions' }]),
  );
  await expandCard();

  const group = await screen.findByRole('group', { name: 'settings.imBot.rows.chats' });
  const rows = within(group).getAllByRole('button', { name: /expandAria/ });
  expect(rows[0]!.getAttribute('aria-label')).toBe('settings.imBot.chats.expandAria:单独群');
  expect(rows).toHaveLength(20);
  expect(screen.getByText('settings.imBot.chats.shownHint:22')).toBeTruthy();

  fireEvent.change(screen.getByLabelText('settings.imBot.chats.searchLabel'), { target: { value: '跟随群20' } });
  expect(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:跟随群20' })).toBeTruthy();
});

it('打开就读完整列表, 私聊固定第一行: 跟随机器人自己的权限档, 没有群成员选项; 群列表不受影响', async () => {
  const DM: ImChatSettingsView = { ...FOLLOWING, chatId: '@dm', kind: 'dm', name: null, avatarUrl: null };
  state.list.mockResolvedValue(listOf([DM, FOLLOWING]));
  state.defaultsGet.mockResolvedValue({ ...(await state.defaultsGet()), permissionMode: 'ask', groupPermissionMode: 'bypassPermissions' });
  render(<ImChatSettingsCard channel="feishu" />);

  const dmRow = await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:settings.imBot.chats.dm.name' });
  expect(state.list).toHaveBeenCalledExactlyOnceWith('feishu', { refresh: false });
  expect(screen.getByRole('button', { name: 'settings.imBot.chats.expandAria:项目群' })).toBeTruthy();

  fireEvent.click(dmRow);
  const permission = await screen.findByRole('combobox', { name: 'settings.imBot.chats.permission.label' });
  expect(permission.textContent).toContain('settings.imBot.chats.permission.followWith');
  expect(screen.queryByText('settings.imBot.chats.members.label')).toBeNull();
  state.confirm.mockResolvedValueOnce(true);
  await pick(permission, /permissionSelector\.modes\.codex\.auto/);
  await waitFor(() => expect(state.set).toHaveBeenCalledWith('feishu', '@dm', { permissionMode: 'auto' }, null));
  expect(state.confirm).toHaveBeenCalledTimes(1);
});

it.each([
  ['settings.imBot.chats.permission.followWith', 'widerConfirm', null],
  [/bypassPermissions/, 'fullAccessConfirm', 'bypassPermissions'],
] as const)('私聊切换权限（%s）时说明私聊范围，取消不保存', async (option, dialog, permissionMode) => {
  const dm: ImChatSettingsView = { ...FOLLOWING, chatId: '@dm', kind: 'dm', name: null, avatarUrl: null, permissionMode: 'ask' };
  state.list.mockResolvedValue({ ...listOf([dm]), channel: 'telegram' });
  state.defaultsGet.mockResolvedValue({ ...(await state.defaultsGet()), permissionMode: 'bypassPermissions' });
  await expandCard('telegram');
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:settings.imBot.chats.dm.name' }));
  const permission = await screen.findByRole('combobox', { name: 'settings.imBot.chats.permission.label' });

  state.confirm.mockResolvedValueOnce(false);
  await pick(permission, option);
  expect(state.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    description: `settings.imBot.chats.${dialog}.dmDescription`,
    confirmVariant: 'destructive',
  }));
  expect(state.set).not.toHaveBeenCalled();

  state.confirm.mockResolvedValueOnce(true);
  await pick(permission, option);
  await waitFor(() => expect(state.set).toHaveBeenCalledExactlyOnceWith('telegram', '@dm', { permissionMode }, null));
});

const PROJECT_ROUTE = {
  agentKind: 'claude-code',
  model: 'claude-opus-5-5',
  providerId: 'anthropic',
  agentDeviceId: null,
  effort: 'xhigh',
} as const;

it('绑定了项目的群跟随项目在「项目与模型」里的模型; 只改推理强度时以项目的模型为基础', async () => {
  const token = 'a'.repeat(24);
  state.list.mockResolvedValue({
    ...listOf([
      {
        ...FOLLOWING,
        project: { token, name: 'cindy', available: true, config: { route: PROJECT_ROUTE, permissionMode: 'bypassPermissions' } },
      },
    ]),
    projects: [{ token, name: 'cindy', permissionMode: 'bypassPermissions' }],
  });
  await openGroup();

  expect(screen.getByTestId('model-trigger').textContent).toBe('claude-opus-5-5|xhigh');
  fireEvent.click(screen.getByRole('button', { name: 'pick-low-effort' }));
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { route: { ...PROJECT_ROUTE, effort: 'low' } }, '项目群'),
  );
});

it('绑定会放宽群里新任务权限的项目前先确认, 取消不保存; 不放宽的直接保存', async () => {
  const wide = { token: 'a'.repeat(24), name: 'cindy', permissionMode: 'bypassPermissions' as const };
  const narrow = { token: 'b'.repeat(24), name: 'docs', permissionMode: 'ask' as const };
  state.list.mockResolvedValue({ ...listOf([FOLLOWING]), projects: [wide, narrow] });
  await openGroup();
  const project = screen.getByRole('combobox', { name: 'settings.imBot.chats.project.label' });

  state.confirm.mockResolvedValueOnce(false);
  await pick(project, 'cindy');
  await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
  expect(state.confirm.mock.calls[0]![0]).toMatchObject({
    title: 'settings.imBot.chats.widerConfirm.title:项目群',
    confirmVariant: 'destructive',
  });
  expect(state.set).not.toHaveBeenCalled();

  await pick(project, 'docs');
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { projectToken: narrow.token }, '项目群'),
  );
  expect(state.confirm).toHaveBeenCalledTimes(1);
});

it('旧 Host 未返回视频选项时隐藏开关，群成员设置仍可用', async () => {
  await openGroup();
  expect(screen.queryByRole('checkbox', { name: /topicVideos.label/ })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: /members.label/ }));
  await waitFor(() => expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { members: true }, '项目群'));
});

it('话题引用视频默认关闭，只保存当前飞书群的选择', async () => {
  state.list.mockResolvedValue(listOf([{ ...FOLLOWING, receiveTopicVideos: false }]));
  await openGroup();
  const toggle = () => screen.getByRole('checkbox', { name: /topicVideos.label/ }) as HTMLInputElement;
  expect(toggle().checked).toBe(false);
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().checked).toBe(true));
  expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { receiveTopicVideos: true }, '项目群');
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().checked).toBe(false));
});

it('勾「群成员也能提问」就保存这个群; 暂停时行上标出, 点「恢复」解除', async () => {
  await openGroup();
  fireEvent.click(screen.getByRole('checkbox', { name: /members.label/ }));
  await waitFor(() => expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { members: true }, '项目群'));

  cleanup();
  vi.clearAllMocks();
  state.list.mockResolvedValue(listOf([{ ...FOLLOWING, members: true, membersPaused: true }]));
  state.resume.mockResolvedValue({ ...FOLLOWING, members: true, membersPaused: false });
  await expandCard();
  expect(await screen.findByText('settings.imBot.chats.members.pausedChip')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:项目群' }));
  expect(await screen.findByText('settings.imBot.chats.members.paused')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'settings.imBot.chats.members.resume' }));
  await waitFor(() => expect(state.resume).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', '项目群'));
  expect(await screen.findByText('settings.imBot.chats.members.chip')).toBeTruthy();
});

it('没开放成员提问时不显示上限; 调高直接保存, 设为不限先确认', async () => {
  const limitName = 'settings.imBot.chats.members.limit.label';
  await openGroup();
  expect(screen.queryByRole('combobox', { name: limitName })).toBeNull();

  cleanup();
  state.list.mockResolvedValue(listOf([{ ...FOLLOWING, members: true }]));
  state.set.mockImplementation(async (_channel: string, _chatId: string, patch: Partial<ImChatSettingsView>) => ({
    ...FOLLOWING, members: true, ...patch,
  }));
  await openGroup();
  const limit = screen.getByRole('combobox', { name: limitName });
  fireEvent.keyDown(limit, { key: 'Enter' });
  fireEvent.click((await screen.findAllByRole('option'))[2]!);
  await waitFor(() => expect(state.set).toHaveBeenCalledExactlyOnceWith('feishu', 'oc_group1', { memberLimit: 50 }, '项目群'));
  expect(state.confirm).not.toHaveBeenCalled();

  state.confirm.mockResolvedValueOnce(false);
  await pick(limit, 'settings.imBot.chats.members.limit.unlimited');
  await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
  expect(state.set).toHaveBeenCalledTimes(1);

  state.confirm.mockResolvedValueOnce(true);
  await pick(limit, 'settings.imBot.chats.members.limit.unlimited');
  await waitFor(() => expect(state.set).toHaveBeenLastCalledWith('feishu', 'oc_group1', { memberLimit: 0 }, '项目群'));
  expect(await screen.findByText('settings.imBot.chats.members.guardUnlimited')).toBeTruthy();
});

it('Telegram: 跟随的权限是机器人自己的档位', async () => {
  state.defaultsGet.mockResolvedValue({ ...(await state.defaultsGet()), groupPermissionMode: 'bypassPermissions', permissionMode: 'ask' });
  state.list.mockResolvedValue({ ...listOf([FOLLOWING]), channel: 'telegram' });
  const permission = await openGroup('telegram');
  await pick(permission, /permissionSelector\.modes\.codex\.ask/);
  await waitFor(() => expect(state.set).toHaveBeenCalledWith('telegram', 'oc_group1', { permissionMode: 'ask' }, '项目群'));
  expect(state.confirm).not.toHaveBeenCalled();
});

it('群聊模型支持选择 Antigravity 插件引擎，且渠道默认是插件引擎时不崩溃并透传 active', async () => {
  await openGroup();
  fireEvent.click(screen.getByRole('button', { name: 'pick-antigravity' }));
  await waitFor(() =>
    expect(state.set).toHaveBeenCalledExactlyOnceWith(
      'feishu',
      'oc_group1',
      {
        route: {
          agentKind: 'acp',
          providerId: 'acp-plugin:cindy-antigravity:antigravity',
          model: 'gemini-3-pro',
          agentDeviceId: null,
          effort: '',
          modelGroup: null,
        },
      },
      '项目群',
    ),
  );

  cleanup();
  vi.clearAllMocks();
  state.list.mockResolvedValue(listOf([FOLLOWING]));
  state.defaultsGet.mockResolvedValue({
    agentKind: 'acp',
    groupPermissionMode: 'ask',
    permissionMode: 'ask',
    agents: {
      'claude-code': { providerId: null, model: 'claude-sonnet-4-6', effort: 'high' },
      codex: { providerId: null, model: 'gpt-5.4', effort: 'high' },
      pi: { providerId: null, model: 'gpt-5.4', effort: 'high' },
      acp: {
        providerId: 'acp-plugin:cindy-antigravity:antigravity',
        model: 'gemini-3-pro',
        effort: '',
      },
    },
  });
  await openGroup();
  expect(screen.getByTestId('plugin-engine-active').textContent).toBe(
    'acp-plugin:cindy-antigravity:antigravity|gemini-3-pro|',
  );
});

it.each([
  ['feishu', 'permission', 'listPermission', 'empty', null],
  ['feishu', 'unavailable', 'listUnavailable', 'empty', null],
  ['feishu', 'permission', 'listPermission', 'empty', 'companion-a'],
  ['discord', 'unavailable', 'listUnavailable', 'emptyChannels', null],
] as const)('%s 名单读取失败（%s）时只说明失败, 刷新成功后才显示空态', async (channel, listError, notice, empty, companionId) => {
  const dm: ImChatSettingsView = { ...FOLLOWING, chatId: '@dm', kind: 'dm', name: null, avatarUrl: null };
  state.list.mockResolvedValue({ ...listOf([dm]), channel, source: 'local', listError });
  render(<ImChatSettingsCard channel={channel} companionId={companionId} />);

  expect(await screen.findByText(`settings.imBot.chats.${notice}`)).toBeTruthy();
  expect(screen.queryByText(`settings.imBot.chats.${empty}`)).toBeNull();
  expect(screen.queryByText('settings.imBot.chats.dm.name')).not.toBeNull();

  state.list.mockResolvedValue({ ...listOf([dm]), channel });
  fireEvent.click(screen.getByRole('button', { name: 'settings.imBot.chats.refresh' }));
  expect(await screen.findByText(`settings.imBot.chats.${empty}`)).toBeTruthy();
  expect(state.list).toHaveBeenLastCalledWith(channel, { refresh: true });
  expect(screen.queryByText(`settings.imBot.chats.${notice}`)).toBeNull();
});

it.each([null, 'companion-a'])('名单读取失败但有已知群时, 群、失败说明和刷新都保留（伙伴 %s）', async (companionId) => {
  state.list.mockResolvedValue({ ...listOf([FOLLOWING]), source: 'local', listError: 'permission' });
  render(<ImChatSettingsCard channel="feishu" companionId={companionId} />);

  expect(await screen.findByRole('button', { name: 'settings.imBot.chats.expandAria:项目群' })).toBeTruthy();
  expect(screen.getByText('settings.imBot.chats.listPermission')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'settings.imBot.chats.refresh' })).toBeTruthy();
  expect(screen.queryByText('settings.imBot.chats.empty')).toBeNull();
});

it.each([
  ['feishu', 'empty'],
  ['discord', 'emptyChannels'],
] as const)('%s 断开时只提示未连接, 不断言没有群', async (channel, empty) => {
  state.list.mockResolvedValue({ ...listOf([]), channel, connected: false, source: 'local' });
  render(<ImChatSettingsCard channel={channel} />);

  expect(await screen.findByText('settings.imBot.chats.notConnected')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'settings.imBot.chats.refresh' })).toBeTruthy();
  expect(screen.queryByText(`settings.imBot.chats.${empty}`)).toBeNull();
});

it.each([
  ['telegram', true], ['telegram', false],
  ['dingtalk', true], ['dingtalk', false],
  ['wecom', true], ['wecom', false],
] as const)('%s 使用本地名单时照常显示本地空态（已连接 %s）', async (channel, connected) => {
  state.list.mockResolvedValue({ ...listOf([]), channel, connected, source: 'local' });
  render(<ImChatSettingsCard channel={channel} />);

  expect(await screen.findByText('settings.imBot.chats.emptyLocal')).toBeTruthy();
  expect(screen.queryByText('settings.imBot.chats.notConnected')).toBeNull();
});
