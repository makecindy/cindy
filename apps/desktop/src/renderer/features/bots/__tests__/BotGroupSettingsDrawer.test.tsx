// @vitest-environment jsdom

import { transferableAbortController } from 'node:util';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotGroupSummary } from '../../../../shared/botGroupChat';
import { BotGroupSettingsDrawer } from '../BotGroupSettingsDrawer';
import { BotsFeatureLayout } from '../BotsFeatureLayout';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { installRepositoryTrustPrompt } from '@/lib/repositoryTrust';
import { registerBotGroupMemberMention } from '../botGroupTextInput';

const nativeAbortController = transferableAbortController();

const mocks = vi.hoisted(() => ({
  groups: [] as BotGroupSummary[],
  updateBotGroup: vi.fn(),
  setBotGroupMembers: vi.fn(),
  deleteBotGroup: vi.fn(),
  refreshBotGroups: vi.fn(),
  showOpenDirectory: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'name' in options ? `${key}:${String(options.name)}` : key,
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));
vi.mock('../botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('../botGroupStore', () => ({
  useBotGroupList: () => ({ groups: mocks.groups, loaded: true }),
  useBotGroupSummary: (id: string) => mocks.groups.find(group => group.id === id) ?? null,
  botGroupApi: () => ({
    updateBotGroup: mocks.updateBotGroup,
    setBotGroupMembers: mocks.setBotGroupMembers,
    deleteBotGroup: mocks.deleteBotGroup,
  }),
  refreshBotGroups: mocks.refreshBotGroups,
}));
vi.mock('../BotAvatar', () => ({
  BotAvatar: ({ bot }: { bot: { name: string } }) => <span data-avatar={bot.name} />,
}));

function group(overrides: Partial<BotGroupSummary> = {}): BotGroupSummary {
  return {
    id: 'g1',
    name: '官网介绍页',
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '', avatarColor: 'red', status: 'active' },
      { botId: 'xiaoman', name: '小满', avatar: '', avatarColor: 'blue', status: 'active' },
      { botId: 'abu', name: '阿布', avatar: '', avatarColor: 'amber', status: 'paused' },
    ],
    organizerBotId: 'mimi',
    projectDir: null,
    lastMessage: null,
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function renderDrawer() {
  return render(
    <MemoryRouter initialEntries={['/bots/groups/g1?groupSettings=1']}>
      <BotGroupSettingsDrawer />
    </MemoryRouter>,
  );
}

it('returns focus to the group composer after mentioning a member from route settings', async () => {
  const router = createMemoryRouter([{
    path: '/bots',
    element: <BotsFeatureLayout />,
    children: [{ path: 'groups/:groupId', element: <textarea aria-label="group composer" /> }],
  }], { initialEntries: ['/bots/groups/g1?groupSettings=1'] });
  render(<RouterProvider router={router} />);
  const composer = screen.getByRole('textbox', { name: 'group composer' });
  const mentionMember = vi.fn(() => true);
  const unregister = registerBotGroupMemberMention('g1', { mentionMember, focus: () => composer.focus() });
  try {
    const [mention] = await screen.findAllByRole('button', { name: 'bots.groupChat.mention.memberAction:小满' });
    fireEvent.click(mention!);
    expect(mentionMember).toHaveBeenCalledWith('xiaoman');
    expect(router.state.location.search).toBe('');
    await waitFor(() => expect(document.activeElement).toBe(composer));
  } finally {
    unregister();
  }
});

function memberRow(name: string): HTMLElement {
  const avatar = screen.getAllByText(name).find((node) => node.closest('.min-h-11'));
  return avatar!.closest('.min-h-11') as HTMLElement;
}

beforeEach(() => {
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
  mocks.groups = [group()];
  mocks.updateBotGroup.mockReset().mockResolvedValue({ ok: true });
  mocks.setBotGroupMembers.mockReset().mockResolvedValue({ ok: true });
  mocks.deleteBotGroup.mockReset().mockResolvedValue({ ok: true });
  mocks.refreshBotGroups.mockReset();
  mocks.showOpenDirectory.mockReset().mockResolvedValue({ success: true, path: '/Users/me/cindy-site' });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: { dialog: { showOpenDirectory: (...args: unknown[]) => mocks.showOpenDirectory(...args) } },
  });
});

afterEach(() => {
  try {
    cleanup();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['scrim', 'close button'] as const)('closes from the %s and clears settings routes', async (target) => {
  const router = createMemoryRouter([{ path: '*', element: <BotGroupSettingsDrawer /> }], {
    initialEntries: ['/bots/groups/g1?groupSettings=1&groupSettingsPage=manage&groupMask=1&keep=1'],
  });
  render(<RouterProvider router={router} />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const dialog = screen.getByRole('dialog');
  fireEvent.pointerDown(dialog, { pointerType: 'mouse', button: 0 });
  fireEvent.click(dialog);
  expect(screen.getByRole('dialog')).toBe(dialog);

  if (target === 'scrim') {
    const scrim = dialog.parentElement!;
    fireEvent.pointerDown(scrim, { pointerType: 'mouse', button: 0 });
    fireEvent.click(scrim);
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
  }
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(router.state.location.pathname).toBe('/bots/groups/g1');
  expect(router.state.location.search).toBe('?keep=1');
  await act(async () => { await router.navigate('/bots/groups/g1?keep=1&groupSettings=1'); });
  expect(screen.getByRole('dialog', { name: 'bots.groupChat.settings.title' })).toBeTruthy();
});

it('keeps IME Escape in the drawer and closes on ordinary Escape', () => {
  renderDrawer();
  const dialog = screen.getByRole('dialog');
  fireEvent.keyDown(dialog, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('dialog')).toBe(dialog);
  fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 229 });
  expect(screen.getByRole('dialog')).toBe(dialog);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the drawer out of the window drag region so its close button stays clickable', () => {
  renderDrawer();
  const dialog = screen.getByRole('dialog');
  expect((dialog.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion).toBe('no-drag');
});

describe('BotGroupSettingsDrawer 分工 settings', () => {
  it('shows members without a permanent organizer', () => {
    renderDrawer();
    expect(memberRow('咪咪')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /setOrganizerNamed/ })).toBeNull();
  });

  it('chooses a project folder through the system picker', async () => {
    renderDrawer();
    const row = screen.getByTestId('bot-group-project-dir');
    expect(row.textContent).toContain('bots.groupChat.settings.projectDirNone');
    expect(screen.getByText('bots.groupChat.settings.projectDirNote')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'bots.groupChat.settings.projectDirClear' })).toBeNull();

    fireEvent.click(within(row).getByRole('button', { name: 'bots.groupChat.settings.projectDirChoose' }));
    await waitFor(() =>
      expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'g1', projectDir: '/Users/me/cindy-site' }),
    );
    expect(mocks.showOpenDirectory).toHaveBeenCalledWith(undefined);
  });

  describe('when the chosen folder needs a trust decision', () => {
    const choose = () => fireEvent.click(screen.getByRole('button', { name: /projectDirCh(oose|ange)$/ }));
    let answer!: (trusted: boolean) => void;
    const confirmTrust = vi.fn();
    let uninstall: () => void;

    beforeEach(() => {
      confirmTrust.mockReset().mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
      uninstall = installRepositoryTrustPrompt({ confirm: confirmTrust, reportFailure: vi.fn() });
      Object.assign(window.electronAPI, {
        worktreeRepositoryTrust: vi.fn(async () => ({ status: 'confirm', repository: '/Users/me/cindy-site' })),
      });
    });
    afterEach(() => uninstall());

    it('asks again for the folder that is already selected without saving it again', async () => {
      mocks.groups = [group({ projectDir: '/Users/me/cindy-site' })];
      renderDrawer();
      choose();
      await waitFor(() => expect(confirmTrust).toHaveBeenCalledExactlyOnceWith('/Users/me/cindy-site'));
      await act(async () => answer(false));
      expect(mocks.updateBotGroup).not.toHaveBeenCalled();
      choose();
      await waitFor(() => expect(confirmTrust).toHaveBeenCalledTimes(2));
      await act(async () => answer(false));
    });

    it.each(['closed settings', 'changed account'] as const)('does not save after the user %s', async (change) => {
      const view = renderDrawer();
      choose();
      await waitFor(() => expect(confirmTrust).toHaveBeenCalledOnce());
      if (change === 'closed settings') view.unmount();
      else act(() => setDataOwnerGeneration(getDataOwnerGeneration().dataOwnerId));
      await act(async () => answer(false));
      expect(mocks.updateBotGroup).not.toHaveBeenCalled();
    });

    it('saves a new folder after the decision', async () => {
      renderDrawer();
      choose();
      await waitFor(() => expect(confirmTrust).toHaveBeenCalledOnce());
      expect(mocks.updateBotGroup).not.toHaveBeenCalled();
      await act(async () => answer(false));
      expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'g1', projectDir: '/Users/me/cindy-site' });
    });
  });

  it('does nothing when the picker is cancelled', async () => {
    mocks.showOpenDirectory.mockResolvedValue({ success: false, path: null });
    renderDrawer();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.settings.projectDirChoose' }));
    await waitFor(() => expect(mocks.showOpenDirectory).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'bots.groupChat.settings.projectDirChoose' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(mocks.updateBotGroup).not.toHaveBeenCalled();
  });

  it.each([
    ['INVALID_PARAMS', 'projectDirSaveFailed'],
    ['PROJECT_NOT_REGISTERED', 'projectDirNotRegistered'],
  ])('changes or clears a chosen folder and explains %s', async (errorCode, hint) => {
    mocks.groups = [group({ projectDir: '/Users/me/old-site' })];
    renderDrawer();
    const row = screen.getByTestId('bot-group-project-dir');
    expect(row.textContent).toContain('old-site');
    expect(row.textContent).not.toContain('/Users/me');

    fireEvent.click(within(row).getByRole('button', { name: 'bots.groupChat.settings.projectDirClear' }));
    await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'g1', projectDir: null }));

    mocks.updateBotGroup.mockResolvedValue({ ok: false, errorCode, message: '' });
    await waitFor(() =>
      expect(
        (within(row).getByRole('button', { name: 'bots.groupChat.settings.projectDirChange' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(within(row).getByRole('button', { name: 'bots.groupChat.settings.projectDirChange' }));
    expect((await screen.findByRole('alert')).textContent).toBe(`bots.groupChat.settings.${hint}`);
    expect(mocks.showOpenDirectory).toHaveBeenCalledWith({ defaultPath: '/Users/me/old-site' });
  });
});

describe('BotGroupSettingsDrawer rename coalescing', () => {
  it('coalesces two rapid edits during an in-flight save and only submits the latest name', async () => {
    let resolveFirst!: (value: { ok: true }) => void;
    const firstSave = new Promise<{ ok: true }>((resolve) => { resolveFirst = resolve; });
    mocks.groups = [group({ name: '初始群名' })];
    mocks.updateBotGroup.mockReturnValueOnce(firstSave).mockResolvedValueOnce({ ok: true });

    const view = renderDrawer();
    const input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '第一次改名' } });
    fireEvent.blur(input);
    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(1);
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(1, { groupId: 'g1', name: '第一次改名' });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '第二次改名' } });
    fireEvent.blur(input);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '第三次改名' } });
    fireEvent.blur(input);
    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(1);

    mocks.groups = [group({ name: '第一次改名' })];
    await act(async () => {
      resolveFirst({ ok: true });
      await firstSave;
    });
    view.rerender(
      <MemoryRouter initialEntries={['/bots/groups/g1?groupSettings=1']}>
        <BotGroupSettingsDrawer />
      </MemoryRouter>,
    );

    await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledTimes(2));
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(2, { groupId: 'g1', name: '第三次改名' });
    expect(input.value).toBe('第三次改名');
  });

  it('submits a second Enter rename after the first Enter save finishes', async () => {
    let resolveFirst!: (value: { ok: true }) => void;
    const firstSave = new Promise<{ ok: true }>((resolve) => { resolveFirst = resolve; });
    mocks.groups = [group({ name: '初始群名' })];
    mocks.updateBotGroup.mockReturnValueOnce(firstSave).mockResolvedValueOnce({ ok: true });

    renderDrawer();
    const input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '群名A' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: '群名B' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await act(async () => {
      resolveFirst({ ok: true });
      await firstSave;
    });

    await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledTimes(2));
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(2, { groupId: 'g1', name: '群名B' });
    expect(input.value).toBe('群名B');
  });

  it('keeps and submits the second rename when the first save fails', async () => {
    let resolveFirst!: (value: { ok: false; errorCode: string }) => void;
    const firstSave = new Promise<{ ok: false; errorCode: string }>((resolve) => { resolveFirst = resolve; });
    mocks.groups = [group({ name: '初始群名' })];
    mocks.updateBotGroup.mockReturnValueOnce(firstSave).mockResolvedValueOnce({ ok: true });

    renderDrawer();
    const input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '第一次改名' } });
    fireEvent.blur(input);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '第二次改名' } });
    fireEvent.blur(input);

    await act(async () => {
      resolveFirst({ ok: false, errorCode: 'INTERNAL' });
      await firstSave;
    });

    await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledTimes(2));
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(2, { groupId: 'g1', name: '第二次改名' });
    expect(input.value).toBe('第二次改名');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('preserves focused second input when the first save fails and submits it on blur', async () => {
    let resolveFirst!: (value: { ok: false; errorCode: string }) => void;
    const firstSave = new Promise<{ ok: false; errorCode: string }>((resolve) => { resolveFirst = resolve; });
    mocks.groups = [group({ name: '初始群名' })];
    mocks.updateBotGroup.mockReturnValueOnce(firstSave).mockResolvedValueOnce({ ok: true });

    renderDrawer();
    const input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '第一次改名' } });
    fireEvent.blur(input);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '编辑中未失焦' } });

    await act(async () => {
      resolveFirst({ ok: false, errorCode: 'INTERNAL' });
      await firstSave;
    });

    expect(input.value).toBe('编辑中未失焦');
    fireEvent.blur(input);
    await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledTimes(2));
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(2, { groupId: 'g1', name: '编辑中未失焦' });
    expect(input.value).toBe('编辑中未失焦');
  });

  it('does not write a queued rename to another group when switching groups or closing the drawer during save', async () => {
    let resolveSwitchFirst!: (value: { ok: true }) => void;
    const switchFirst = new Promise<{ ok: true }>((resolve) => { resolveSwitchFirst = resolve; });
    mocks.groups = [group({ id: 'g1', name: '第一群' }), group({ id: 'g2', name: '第二群' })];
    mocks.updateBotGroup.mockReturnValueOnce(switchFirst).mockResolvedValue({ ok: true });

    const router = createMemoryRouter([{ path: '*', element: <BotGroupSettingsDrawer /> }], {
      initialEntries: ['/bots/groups/g1?groupSettings=1'],
    });
    render(<RouterProvider router={router} />);

    const g1Input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;
    fireEvent.focus(g1Input);
    fireEvent.change(g1Input, { target: { value: '第一群新名1' } });
    fireEvent.blur(g1Input);
    fireEvent.focus(g1Input);
    fireEvent.change(g1Input, { target: { value: '第一群新名2' } });
    fireEvent.blur(g1Input);

    await act(async () => { await router.navigate('/bots/groups/g2?groupSettings=1'); });
    await act(async () => {
      resolveSwitchFirst({ ok: true });
      await switchFirst;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(1);
    expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'g1', name: '第一群新名1' });
    expect((screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement).value).toBe('第二群');

    let resolveCloseFirst!: (value: { ok: true }) => void;
    const closeFirst = new Promise<{ ok: true }>((resolve) => { resolveCloseFirst = resolve; });
    mocks.updateBotGroup.mockReset().mockReturnValueOnce(closeFirst).mockResolvedValue({ ok: true });

    const g2Input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;
    fireEvent.focus(g2Input);
    fireEvent.change(g2Input, { target: { value: '第二群新名1' } });
    fireEvent.blur(g2Input);
    fireEvent.focus(g2Input);
    fireEvent.change(g2Input, { target: { value: '第二群新名2' } });
    fireEvent.blur(g2Input);

    fireEvent.click(screen.getByRole('button', { name: 'bots.close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => { await router.navigate('/bots/groups/g1?groupSettings=1'); });
    await act(async () => {
      resolveCloseFirst({ ok: true });
      await closeFirst;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(1);
    expect(mocks.updateBotGroup).toHaveBeenCalledWith({ groupId: 'g2', name: '第二群新名1' });
    expect((screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement).value).toBe('第一群');
  });

  it('restores the original name via follow-up save if first save succeeded, and skips redundant save if first save failed', async () => {
    let resolveSucceeded!: (value: { ok: true }) => void;
    const succeededSave = new Promise<{ ok: true }>((resolve) => { resolveSucceeded = resolve; });
    mocks.groups = [group({ name: '初始群名' })];
    mocks.updateBotGroup.mockReturnValueOnce(succeededSave).mockResolvedValueOnce({ ok: true });

    const view = renderDrawer();
    const input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '临时改名' } });
    fireEvent.blur(input);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '初始群名' } });
    fireEvent.blur(input);

    await act(async () => {
      resolveSucceeded({ ok: true });
      await succeededSave;
    });

    await waitFor(() => expect(mocks.updateBotGroup).toHaveBeenCalledTimes(2));
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(1, { groupId: 'g1', name: '临时改名' });
    expect(mocks.updateBotGroup).toHaveBeenNthCalledWith(2, { groupId: 'g1', name: '初始群名' });
    expect(input.value).toBe('初始群名');
    view.unmount();

    let resolveFailed!: (value: { ok: false; errorCode: string }) => void;
    const failedSave = new Promise<{ ok: false; errorCode: string }>((resolve) => { resolveFailed = resolve; });
    mocks.groups = [group({ name: '初始群名' })];
    mocks.updateBotGroup.mockReset().mockReturnValueOnce(failedSave);

    renderDrawer();
    const input2 = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;

    fireEvent.focus(input2);
    fireEvent.change(input2, { target: { value: '临时改名' } });
    fireEvent.blur(input2);

    fireEvent.focus(input2);
    fireEvent.change(input2, { target: { value: '初始群名' } });
    fireEvent.blur(input2);

    await act(async () => {
      resolveFailed({ ok: false, errorCode: 'INTERNAL' });
      await failedSave;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(1);
    expect(input2.value).toBe('初始群名');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('rename review', () => {
  const rename = (input: HTMLInputElement, value: string) => {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
  };
  const setup = () => {
    let release!: (result: {ok: boolean; errorCode?: string}) => void;
    const first = new Promise<{ok: boolean; errorCode?: string}>((resolve) => { release = resolve; });
    mocks.updateBotGroup.mockReturnValueOnce(first);
    mocks.groups = [group({ name: 'Original' })];
    const view = renderDrawer();
    const input = screen.getByLabelText('bots.groupChat.nameLabel') as HTMLInputElement;
    rename(input, 'One');
    return { input, view, finish: (ok: boolean) => act(async () => {
      release(ok ? {ok} : {ok, errorCode: 'INTERNAL'});
      await first;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }) };
  };
  it('stops after two failures without resubmitting either name', async () => {
    const {input, finish} = setup();
    mocks.updateBotGroup.mockRejectedValueOnce(new Error('failed again'));
    rename(input, 'Two');
    await finish(false);
    expect(mocks.updateBotGroup.mock.calls.map(([item]) => item.name)).toEqual(['One', 'Two']);
    expect(input.value).toBe('Original');
  });
  it('abandons pending work when the data owner changes', async () => {
    const owner = await import('@/contexts/dataOwnerGeneration');
    const initial = owner.getDataOwnerGeneration();
    try {
      const {input, finish} = setup();
      rename(input, 'Old owner queued');
      act(() => owner.setDataOwnerGeneration('other-owner'));
      await finish(true);
      expect(mocks.updateBotGroup).toHaveBeenCalledTimes(1);
      expect(mocks.refreshBotGroups).not.toHaveBeenCalled();
    } finally { act(() => owner.setDataOwnerGeneration(initial.dataOwnerId, initial.generation)); }
  });
  it('does not replay an old queued value on a later save if the same drawer survives an owner change', async () => {
    const owner = await import('@/contexts/dataOwnerGeneration');
    const initial = owner.getDataOwnerGeneration();
    try {
      const {input, finish} = setup();
      rename(input, 'Old owner queued');
      act(() => owner.setDataOwnerGeneration('other-owner'));
      await finish(true);
      await act(async () => { rename(input, 'New owner choice'); });
      expect(mocks.updateBotGroup.mock.calls.map(([item]) => item.name)).toEqual(['One', 'New owner choice']);
    } finally { act(() => owner.setDataOwnerGeneration(initial.dataOwnerId, initial.generation)); }
  });
  it('accepts a later legitimate change to a skipped intermediate name after returning to the original', async () => {
    const {input, finish, view} = setup();
    rename(input, 'Original');
    await finish(true);
    expect(mocks.updateBotGroup).toHaveBeenCalledTimes(2);
    const refresh = (name: string, updatedAt: number) => {
      mocks.groups = [group({ name, updatedAt })];
      view.rerender(<MemoryRouter initialEntries={['/bots/groups/g1?groupSettings=1']}><BotGroupSettingsDrawer /></MemoryRouter>);
    };
    refresh('Original', 3);
    refresh('One', 4);
    expect(input.value).toBe('One');
  });
});
