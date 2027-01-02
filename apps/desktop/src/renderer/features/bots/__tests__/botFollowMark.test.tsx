// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { buildAgentIslandSidebarVisibilityInput } from '@/features/device-link/agentIslandRemoteSessions';

const h = vi.hoisted(() => ({
  profiles: [] as Array<Record<string, unknown>>,
  remote: [] as Array<Record<string, unknown>>,
  cindyIds: new Set<string>(),
  groups: [] as Array<{ id: string; assistantSessionIds: string[] }>,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: { names?: string }) => `${key}:${options?.names ?? ''}`,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => h.profiles,
  hasLoadedBotProfiles: () => true,
  ensureBotProfilesLoaded: vi.fn(async () => h.profiles),
}));

vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => h.remote, useRemoteCindyIds: () => h.cindyIds }));

vi.mock('../botGroupStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../botGroupStore')>(),
  useBotGroupList: () => ({ groups: h.groups, loaded: true }),
}));

import { BotFollowMark, useSessionFollowers } from '../BotFollowMark';
import { LIVE_BLACK_CAT_AVATAR } from '../botAvatarIdentity';
import { useTaskCreatorIndexWithGroupTasks } from '../useBotWorkspaceData';
import {
  __testing,
  isSessionOwnedByExplicitPartner,
  matchesTaskCreators,
  taskBotKey,
  useSessionAttachedBot,
  useSessionDelegatingBot,
  useTaskCreatorIndex,
  useTaskCreatorOptions,
} from '../botFollowScopes';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';
import { taskCreatorFilterKey } from '../cindyDeviceRoster';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

function Row({ session: value }: { session: Session }) {
  return <BotFollowMark followers={useSessionFollowers(value)} />;
}

const bot = (id: string, name: string, patch: Record<string, unknown> = {}) => ({
  id, name, avatar: '', avatarColor: 'blue', enabled: true, status: 'active', hiddenAt: null, ...patch,
});
const session = (patch: Partial<Session> = {}) => ({
  id: 's1', status: 'active', source: 'desktop', workingDir: '/Users/me/repo/packages/app', ...patch,
}) as Session;

let changed: (() => void) | null = null;
const followScopes = vi.fn(async (): Promise<Array<{ botId: string; sessionIds?: string[]; delegatedSessionIds?: string[] }>> =>
  [{ botId: 'bot-1', sessionIds: ['s1', 's2'] }]);

beforeEach(() => {
  __testing.reset();
  resetCompanionCloudStoreForTests();
  h.remote = [];
  h.groups = [];
  h.cindyIds = new Set();
  h.profiles = [bot('bot-1', 'Dash'), bot('bot-2', 'Lizi')];
  followScopes.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'darwin',
    localDb: { bots: { workbench: { followScopes } } },
    maker: { onBotWorkbenchChanged: (cb: () => void) => { changed = cb; return () => { changed = null; }; } },
  };
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('BotFollowMark', () => {
  it('marks an exact responsible task with its Bot, loading the scopes once for all rows', async () => {
    await act(async () => {
      render(<><Row session={session()} /><Row session={session({ id: 's2' })} /></>);
    });
    const marks = screen.getAllByTestId('bot-follow-mark');
    expect(marks).toHaveLength(2);
    expect(marks[0]!.getAttribute('aria-label')).toBe('bots.workbench.followingMark:Dash');
    expect(followScopes).toHaveBeenCalledTimes(1);
  });

  it('stays empty for unrelated tasks, for Bot-owned or remote tasks, and for hidden Bots', async () => {
    await act(async () => {
      render(<>
        <Row session={session({ id: 'unrelated', workingDir: '/Users/me/repo' })} />
        <Row session={session({ source: 'bot' })} />
        <Row session={session({ remoteHostId: 'ssh-1' })} />
      </>);
    });
    expect(screen.queryByTestId('bot-follow-mark')).toBeNull();

    cleanup();
    h.profiles = [bot('bot-1', 'Dash', { hiddenAt: 1 })];
    await act(async () => { render(<Row session={session()} />); });
    expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
  });

  it('retries a failed first load instead of leaving the marker missing', async () => {
    vi.useFakeTimers();
    try {
      followScopes.mockRejectedValueOnce(new Error('host not ready'));
      await act(async () => { render(<Row session={session()} />); });
      expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(screen.getByTestId('bot-follow-mark')).toBeTruthy();
      expect(followScopes).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloads when a workbench changes', async () => {
    await act(async () => { render(<Row session={session()} />); });
    followScopes.mockResolvedValueOnce([
      { botId: 'bot-1', sessionIds: ['s1', 's2'] },
      { botId: 'bot-2', sessionIds: ['s1'] },
    ]);
    await act(async () => { changed?.(); });
    expect(screen.getByTestId('bot-follow-mark').getAttribute('aria-label'))
      .toBe('bots.workbench.followingMark:Dash and Lizi');
  });

  it('renders a static minimalist cat paw mark (never a live cat head or canvas) for live-black-cat companions in the sidebar task list', async () => {
    h.profiles = [bot('bot-1', '能工智人', { avatar: LIVE_BLACK_CAT_AVATAR })];
    const { container } = await act(async () => render(<Row session={session()} />));
    const mark = screen.getByTestId('bot-follow-mark');
    expect(mark.getAttribute('aria-label')).toBe('bots.workbench.followingMark:能工智人');
    expect(screen.getByTestId('cindy-cat-paw-mark')).toBeTruthy();
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('[data-companion-live-cat]')).toBeNull();

    cleanup();
    h.profiles = [bot('bot-1', 'Dash', { avatar: '🦊' })];
    await act(async () => { render(<Row session={session()} />); });
    expect(screen.queryByTestId('cindy-cat-paw-mark')).toBeNull();
    expect(screen.getByTestId('bot-follow-mark').textContent).toBe('🦊');
  });
});

it('never marks same-directory bystanders, but marks a responsible task after a project move', async () => {
  await act(async () => render(<><Row session={session({ id: 'unrelated' })} /><Row session={session({ workingDir: '/moved' })} /></>));
  expect(screen.getAllByTestId('bot-follow-mark')).toHaveLength(1);
});
it('does not infer responsibility from an older host directory-only payload', async () => {
  followScopes.mockResolvedValueOnce([{ botId: 'bot-1', directories: ['/Users/me/repo'] }] as any);
  await act(async () => render(<Row session={session()} />));
  expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
});
describe('useSessionDelegatingBot', () => {
  function Owner({ session: value }: { session: Session }) {
    const bot = useSessionDelegatingBot(value);
    return <span data-testid="owner">{bot ? bot.name : 'none'}</span>;
  }

  it("names the Bot only for its own background task, not for an ordinary task it took over", async () => {
    followScopes.mockResolvedValueOnce([
      { botId: 'bot-1', sessionIds: ['s1', 's2'], delegatedSessionIds: ['s2'] },
      { botId: 'bot-2', sessionIds: ['s1'], delegatedSessionIds: [] },
    ]);
    await act(async () => render(<><Owner session={session()} /><Owner session={session({ id: 's2' })} /></>));
    expect(screen.getAllByTestId('owner').map((node) => node.textContent)).toEqual(['none', 'Dash']);
    expect(followScopes).toHaveBeenCalledTimes(1);
  });

  it('keeps the creator avatar after archiving but does not carry over a mere follow relationship', async () => {
    followScopes.mockResolvedValueOnce([{ botId: 'bot-1', sessionIds: ['s2', 's3'], delegatedSessionIds: ['s2'] }]);
    const archived = session({ id: 's2', status: 'archived' });
    await act(async () => render(<><Owner session={archived} /><Row session={archived} /><Row session={session({id: 's3', status: 'archived'})} /></>));
    expect(screen.getByTestId('owner').textContent).toBe('Dash');
    expect(screen.getAllByTestId('bot-follow-mark')).toHaveLength(1);
    expect(screen.getByTestId('bot-follow-mark').getAttribute('aria-label')).toBe('bots.workbench.createdMark:Dash');
  });

  it('does not guess from an older host that only lists responsibilities', async () => {
    await act(async () => render(<Owner session={session()} />));
    expect(screen.getByTestId('owner').textContent).toBe('none');
  });
});

it('removes marks when a task is released', async () => {
  await act(async () => render(<Row session={session()} />));
  expect(screen.getByTestId('bot-follow-mark')).toBeTruthy();
  followScopes.mockResolvedValueOnce([]);
  await act(async () => changed?.());
  expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
});


it('keeps different companions on their own task IDs, including directory-free tasks', async () => {
  followScopes.mockResolvedValueOnce([{ botId: 'bot-1', sessionIds: ['s1'] }, { botId: 'bot-2', sessionIds: ['s2'] }]);
  await act(async () => render(<><Row session={session({ workingDir: null })} /><Row session={session({ id: 's2' })} /><Row session={session({ deviceLinkDeviceId: 'remote' })} /></>));
  expect(screen.getAllByTestId('bot-follow-mark').map(mark => mark.getAttribute('aria-label'))).toEqual(['bots.workbench.followingMark:Dash', 'bots.workbench.followingMark:Lizi']);
});
it('ignores a late responsibility snapshot after switching owners', async () => {
  let finish!: (value: Array<{ botId: string; sessionIds: string[] }>) => void;
  followScopes.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<Row session={session()} />);
  await act(async () => { setDataOwnerGeneration('next-owner'); view.rerender(<Row session={session()} />); });
  followScopes.mockResolvedValueOnce([]);
  await act(async () => { finish([{ botId: 'bot-1', sessionIds: ['s1'] }]); changed?.(); });
  expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
});

it('uses the remote computer identity for marks and never borrows a same-ID local Bot', async () => {
  h.remote = [{ ...bot('bot-1', 'Remote Dash'), deviceId: 'laptop', followingSessionIds: ['s1'] }];
  const view = render(<Row session={session({ deviceLinkDeviceId: 'laptop' })} />);
  await act(async () => {});
  expect(screen.getByTestId('bot-follow-mark').getAttribute('aria-label')).toContain('Remote Dash');
  view.rerender(<Row session={session({ deviceLinkDeviceId: 'other-computer' })} />);
  expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
  h.remote = [];
  view.rerender(<Row session={session({ deviceLinkDeviceId: 'laptop' })} />);
  expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
});

it('shows the remote creator mark when an older host only provides task-card attribution', async () => {
  h.remote = [{ ...bot('bot-1', 'Remote Dash'), deviceId: 'laptop', followingSessionIds: [], delegatedSessionIds: ['s1'] }];
  const view = render(<Row session={session({ deviceLinkDeviceId: 'laptop' })} />);
  await act(async () => {});
  expect(screen.getByTestId('bot-follow-mark').getAttribute('aria-label')).toContain('Remote Dash');
  view.rerender(<Row session={session({ deviceLinkDeviceId: 'laptop', status: 'archived' })} />);
  expect(screen.getByTestId('bot-follow-mark').getAttribute('aria-label')).toBe('bots.workbench.createdMark:Remote Dash');
  view.rerender(<Row session={session({ deviceLinkDeviceId: 'other' })} />);
  expect(screen.queryByTestId('bot-follow-mark')).toBeNull();
});

it('filters single and multiple creators, including archived tasks, independently of follow responsibility', async () => {
  followScopes.mockResolvedValueOnce([
    { botId: 'bot-1', sessionIds: ['s1'], delegatedSessionIds: ['s2'] },
    { botId: 'bot-2', sessionIds: ['s3'], delegatedSessionIds: ['s3'] },
  ]);
  h.remote = [{ ...bot('bot-1', 'Remote Dash'), deviceId: 'laptop', delegatedSessionIds: ['s2'] }];
  const { result } = renderHook(useTaskCreatorIndex);
  await act(async () => {});
  const local = taskBotKey({ id: 'bot-1' });
  const remote = taskBotKey({ id: 'bot-1', deviceId: 'laptop' });
  const tasks = [session(), session({ id: 's2', status: 'archived' }), session({ id: 's3' }),
    session({ id: 's2', deviceLinkDeviceId: 'laptop' }), session({ id: 's2', deviceLinkDeviceId: 'other' })];
  const matching = (selection: 'all' | string[]) => tasks.filter(task => matchesTaskCreators(task, selection, result.current));
  expect(matching('all')).toEqual(tasks);
  expect(matching([local])).toEqual([tasks[1]]);
  expect(matching([remote])).toEqual([tasks[3]]);
  expect(matching([local, remote])).toEqual([tasks[1], tasks[3]]);
});

it('counts every task in a teammate project as that teammate, on this computer and on another', async () => {
  followScopes.mockResolvedValueOnce([]);
  h.remote = [{ ...bot('bot-1', 'Remote Dash'), deviceId: 'laptop' }];
  const { result } = renderHook(useTaskCreatorIndex);
  await act(async () => {});
  const home = (id: string) => `/Users/me/Library/Application Support/Cindy/owners/ab12/bots/${id}/workspace`;
  const tasks = [
    session({ id: 'in-project', projectDir: home('bot-1') }),
    session({ id: 'remote-project', projectDir: 'C:\\Users\\me\\AppData\\Cindy\\owners\\ab12\\bots\\bot-1\\workspace', deviceLinkDeviceId: 'laptop' }),
    session({ id: 'other-teammate', projectDir: home('bot-2') }),
    session({ id: 'mine' }),
  ];
  const matching = (selection: 'none' | string[]) => tasks.filter(task => matchesTaskCreators(task, selection, result.current));
  expect(matching([taskBotKey({ id: 'bot-1' })])).toEqual([tasks[0]]);
  expect(matching([taskBotKey({ id: 'bot-1', deviceId: 'laptop' })])).toEqual([tasks[1]]);
  expect(matching([taskBotKey({ id: 'bot-2' })])).toEqual([tasks[2]]);
  expect(matching('none')).toEqual([tasks[3]]);
});

it('offers one Cindy across computers without merging a custom namesake or unrelated same-ID bots', async () => {
  h.profiles = [bot('cindy-default', 'Cindy'), bot('custom', 'Cindy')];
  h.remote = [
    { ...bot('remote-cindy', 'Renamed', { templateId: 'cindy' }), deviceId: 'laptop', deviceName: 'Laptop', delegatedSessionIds: ['remote-child'] },
    { ...bot('custom', 'Cindy'), deviceId: 'laptop', delegatedSessionIds: ['custom-child'] },
  ];
  followScopes.mockResolvedValueOnce([{ botId: 'cindy-default', delegatedSessionIds: ['local-child'] }]);
  const { result, rerender } = renderHook(() => ({ options: useTaskCreatorOptions(), index: useTaskCreatorIndex() }));
  await act(async () => {});
  expect(result.current.options).toHaveLength(3);
  const cindy = result.current.options.find(bot => bot.id === 'cindy-default')!;
  expect(cindy.filterMemberKeys).toEqual([taskBotKey({ id: 'cindy-default' }), taskBotKey({ id: 'remote-cindy', deviceId: 'laptop' })]);
  expect(cindy.deviceName).toBeUndefined();
  const { taskCreatorFilterKey } = await import('../cindyDeviceRoster');
  const selected = [taskCreatorFilterKey(cindy)];
  const tasks = [session({ id: 'local-child' }), session({ id: 'remote-child', deviceLinkDeviceId: 'laptop', status: 'archived' }),
    session({ id: 'custom-child', deviceLinkDeviceId: 'laptop' }), session()];
  expect(tasks.filter(task => matchesTaskCreators(task, selected, result.current.index))).toEqual(tasks.slice(0, 2));
  expect(tasks.filter(task => matchesTaskCreators(task, 'none', result.current.index))).toEqual([tasks[3]]);
  h.remote = [...h.remote, { ...bot('new-cindy', 'Cindy', { templateId: 'cindy' }), deviceId: 'new-host', delegatedSessionIds: ['new-child'] }];
  rerender();
  expect(result.current.options).toHaveLength(3);
  expect(matchesTaskCreators(session({ id: 'new-child', deviceLinkDeviceId: 'new-host' }), selected, result.current.index)).toBe(true);
});

it('keeps detached histories visible through restore while hiding tasks still owned by a teammate', async () => {
  const { result } = renderHook(useTaskCreatorIndex);
  await act(async () => {});
  const retained = session({
    id: 'retained-after-deletion',
    status: 'archived',
    projectDir: '/Users/me/Cindy/owners/ab12/bots/deleted-bot/workspace',
  });
  const owned = session({
    id: 'archived-partner-task',
    status: 'archived',
    projectDir: '/Users/me/Cindy/owners/ab12/bots/bot-1/workspace',
  });
  expect(matchesTaskCreators(retained, 'none', result.current)).toBe(true);
  expect(matchesTaskCreators({ ...retained, status: 'active' }, 'none', result.current)).toBe(true);
  expect(matchesTaskCreators(owned, 'none', result.current)).toBe(false);
  expect(matchesTaskCreators({ ...owned, status: 'active' }, 'none', result.current)).toBe(false);
  expect(matchesTaskCreators({ ...owned, status: 'active', deviceLinkDeviceId: 'other-device' }, 'none', result.current)).toBe(true);
});

it('hides retired copies and filters one cloud companion across its old and current computers', async () => {
  h.profiles = [bot('cindy-default', 'Cindy'), bot('cloud-bot', 'Cindy')];
  h.remote = [{ ...bot('cloud-bot', 'Cindy'), deviceId: 'laptop', delegatedSessionIds: ['remote-child'] }];
  resetCompanionCloudStoreForTests({ enabled: true, selfDeviceId: 'desktop', humanActorId: 'human', demotedBotIds: ['cindy-default'],
    actors: [{ id: 'actor', externalId: 'cloud-bot', name: 'Cindy', avatar: null, homeDeviceId: 'laptop', homeDevice: { deviceId: 'laptop', name: 'Mac Studio', online: true, isSelf: false } }] });
  followScopes.mockResolvedValueOnce([{ botId: 'cloud-bot', delegatedSessionIds: ['local-child'] }]);
  const { result } = renderHook(() => ({ options: useTaskCreatorOptions(), index: useTaskCreatorIndex() }));
  await act(async () => {});
  expect(result.current.options).toHaveLength(1);
  const option = result.current.options[0]!;
  expect(option.id).toBe('cloud-bot');
  expect(option.deviceName).toBeUndefined();
  expect(option.filterMemberKeys).toContain(taskBotKey({ id: 'cloud-bot' }));
  const { taskCreatorFilterKey } = await import('../cindyDeviceRoster');
  const selection = [taskCreatorFilterKey(option)];
  expect(matchesTaskCreators(session({ id: 'local-child', status: 'archived' }), selection, result.current.index)).toBe(true);
  expect(matchesTaskCreators(session({ id: 'remote-child', deviceLinkDeviceId: 'laptop' }), selection, result.current.index)).toBe(true);
});

it.each(['routine', 'channel'])('uses exact local/remote ownership for %s avatars and filtering', async role => {
  h.remote = [bot('bot-1', 'Remote Dash', { deviceId: 'remote', deviceName: 'Mac' })];
  const local = session({ source: 'bot', companion: { id: 'bot-1', role }, status: 'archived' });
  const remote = session({ ...local, deviceLinkDeviceId: 'remote' });
  await act(async () => render(<><Row session={local} /><Row session={remote} /></>));
  expect(screen.getAllByTestId('bot-follow-mark').map(mark => mark.getAttribute('aria-label')))
    .toEqual(['bots.workbench.ownedMark:Dash', 'bots.workbench.ownedMark:Remote Dash']);
  const { result } = renderHook(useTaskCreatorIndex);
  const localKey = taskBotKey({ id: 'bot-1' });
  const remoteKey = taskBotKey({ id: 'bot-1', deviceId: 'remote' });
  expect(matchesTaskCreators(local, [localKey], result.current)).toBe(true);
  expect(matchesTaskCreators(remote, [localKey], result.current)).toBe(false);
  expect(matchesTaskCreators(remote, [remoteKey], result.current)).toBe(true);
  expect(matchesTaskCreators(local, [localKey, remoteKey], result.current)).toBe(true);
  expect(matchesTaskCreators(local, 'none', result.current)).toBe(false);
  expect(matchesTaskCreators(remote, 'none', new Map())).toBe(false);
});

it('keeps a cloud-only Cindy selection valid when identity and its home roster arrive', async () => {
  resetCompanionCloudStoreForTests({ enabled: true, selfDeviceId: 'desktop', humanActorId: 'human', demotedBotIds: [],
    actors: [{ id: 'actor', externalId: 'cloud-cindy', name: 'Cindy', avatar: null, homeDeviceId: 'laptop' }] });
  const { normalizeTaskCreators } = await import('../../cc-agent/hooks/helpers/sidebarFilterCore');
  const { result, rerender } = renderHook(() => ({ options: useTaskCreatorOptions(), index: useTaskCreatorIndex() }));
  const old = [JSON.stringify(['companion', 'cloud-cindy'])];
  expect(result.current.options.find(b => b.id === 'cloud-cindy')?.filterKey).toBe(old[0]);
  h.cindyIds = new Set(['cloud-cindy']);
  rerender();
  const known = result.current.options.find(b => b.id === 'cloud-cindy')!;
  const cindyKey = JSON.stringify(['teammate', 'cindy']);
  expect(known.filterKey).toBe(cindyKey);
  expect(known.deviceName).toBeUndefined();
  expect(normalizeTaskCreators(old, result.current.options)).toEqual([cindyKey]);
  h.remote = [{ ...bot('cloud-cindy', 'Renamed', { templateId: 'cindy' }), deviceId: 'laptop', delegatedSessionIds: ['child'] }];
  rerender();
  const selected = normalizeTaskCreators(old, result.current.options);
  expect(matchesTaskCreators(session({ id: 'child', deviceLinkDeviceId: 'laptop' }), selected, result.current.index)).toBe(true);
  expect(normalizeTaskCreators([...old, cindyKey], result.current.options)).toEqual([cindyKey]);
});

it('matches modern V2 remote send_to_session tasks via followingSessionIds and archived createdBySession.botId', async () => {
  h.remote = [
    {
      ...bot('bot-remote', 'Remote Helper'),
      deviceId: 'win-host',
      followingSessionIds: ['v2-active-child'],
      delegatedSessionIds: [],
    },
  ];
  const { result } = renderHook(useTaskCreatorIndex);
  await act(async () => {});
  const remoteKey = taskBotKey({ id: 'bot-remote', deviceId: 'win-host' });
  const activeProjectTask = session({
    id: 'v2-active-child',
    deviceLinkDeviceId: 'win-host',
    projectDir: 'C:\\Users\\me\\projects\\app',
  });
  const archivedProjectTask = session({
    id: 'v2-archived-child',
    status: 'archived',
    deviceLinkDeviceId: 'win-host',
    projectDir: 'C:\\Users\\me\\projects\\app',
    createdBySession: {
      kind: 'session',
      sessionId: 'main-remote',
      deviceId: 'win-host',
      botId: 'bot-remote',
    },
  });
  expect(matchesTaskCreators(activeProjectTask, [remoteKey], result.current)).toBe(true);
  expect(matchesTaskCreators(archivedProjectTask, [remoteKey], result.current)).toBe(true);
  expect(matchesTaskCreators(activeProjectTask, 'none', result.current)).toBe(false);
});

it('hides group assistant tasks and group-spawned children under creators=none without marking them as explicit partner tasks', async () => {
  h.profiles = [bot('bot-a', 'Alpha')];
  const groupMain = session({ id: 'group-cindy-main' });
  const groupArchived = session({ id: 'group-cindy-archived', status: 'archived' });
  const groupChild = session({
    id: 'group-cindy-child',
    status: 'archived',
    createdBySession: { kind: 'session', sessionId: 'group-cindy-main', groupId: 'g-1', groupName: 'Team' },
  });
  const groupGrandchild = session({
    id: 'group-cindy-grandchild',
    createdBySession: { kind: 'session', sessionId: 'group-cindy-child' },
  });
  const ownTask = session({ id: 'own-task' });
  h.groups = [{ id: 'g-1', assistantSessionIds: [groupMain.id, groupArchived.id] }];
  const groupTasks = [groupMain, groupArchived, groupChild, groupGrandchild];
  const sessions = [...groupTasks, ownTask];
  const { result } = renderHook(() => useTaskCreatorIndexWithGroupTasks(sessions));
  await act(async () => {});
  const index = result.current;
  const alphaKey = taskBotKey({ id: 'bot-a' });

  for (const task of groupTasks) {
    expect(isSessionOwnedByExplicitPartner(task, index)).toBe(false);
    expect(matchesTaskCreators(task, 'none', index)).toBe(false);
    expect(matchesTaskCreators(task, [alphaKey], index)).toBe(false);
    expect(matchesTaskCreators(task, 'all', index)).toBe(true);
  }
  expect(matchesTaskCreators(groupChild, 'none', new Map())).toBe(false);
  expect(matchesTaskCreators(ownTask, 'none', index)).toBe(true);

  const visibility = buildAgentIslandSidebarVisibilityInput(sessions, {
    rules: {
      mode: 'tasks',
      hideAutomations: false,
      hideTaskCreated: false,
      creators: 'none',
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
    },
    hiddenProjectKeys: new Set(),
    pinnedProjectKeys: new Set(),
    taskCreatorIndex: index,
    localPlatform: 'darwin',
    now: 2_000,
  }, { dataOwnerId: 'test-owner', ownerGeneration: 1 });
  expect(visibility.knownSessionIds).toContain(ownTask.id);
  expect(visibility.hiddenSessionIds).toEqual([groupMain.id, groupGrandchild.id]);
});

it('resolves originating partner badge from createdBySession.botId and teammate workspace folder even without followScopes', async () => {
  h.profiles = [
    { id: 'bot-a', name: 'Alpha', avatar: '', avatarColor: 'blue', enabled: true, status: 'active' },
    { id: 'bot-b', name: 'Beta', avatar: '', avatarColor: 'green', enabled: true, status: 'active' },
  ];
  const createdInProject = session({
    id: 'proj-task-1',
    workingDir: '/tmp/user-repo',
    createdBySession: { kind: 'session', sessionId: 'bot-a-chat', botId: 'bot-a', botName: 'Alpha' },
  });
  const folderTask = session({
    id: 'folder-task-1',
    workingDir: '/tmp/cindy-home/owners/u1/bots/bot-b/workspace',
  });
  const { result: createdResult } = renderHook(() => useSessionFollowers(createdInProject));
  const { result: folderResult } = renderHook(() => useSessionFollowers(folderTask));
  await act(async () => {});
  expect(createdResult.current).toEqual([
    expect.objectContaining({ id: 'bot-a', name: 'Alpha', taskRelation: 'created' }),
  ]);
  expect(folderResult.current).toEqual([
    expect.objectContaining({ id: 'bot-b', name: 'Beta', taskRelation: 'created' }),
  ]);
});

it('uses only the specified origin for a device-qualified partner badge and creator filter', async () => {
  h.profiles = [bot('cindy-default', 'Local Cindy')];
  const task = session({
    deviceLinkDeviceId: 'task-host',
    createdBySession: { kind: 'session', sessionId: 'remote-chat', botId: 'cindy-default', deviceId: 'creator-host' },
  });
  const { result, rerender } = renderHook(() => ({
    followers: useSessionFollowers(task),
    index: useTaskCreatorIndex(),
  }));
  await act(async () => {});
  expect(result.current.followers).toEqual([]);
  const cindyKey = taskCreatorFilterKey({ id: 'cindy-default' });
  expect(matchesTaskCreators(task, [cindyKey], result.current.index)).toBe(false);

  h.remote = [{ ...bot('cindy-default', 'Task host Cindy'), deviceId: 'task-host' }];
  rerender();
  expect(result.current.followers).toEqual([]);

  h.remote = [...h.remote, { ...bot('cindy-default', 'Creator Cindy'), deviceId: 'creator-host' }];
  rerender();
  expect(result.current.followers).toEqual([
    expect.objectContaining({ name: 'Creator Cindy', deviceId: 'creator-host', taskRelation: 'created' }),
  ]);
  expect(matchesTaskCreators(task, [cindyKey], result.current.index)).toBe(true);
});

it('uses followScopesV2 attachedSessionIds for ownedMark, attached-bot lookup, and creator filtering without mixing plain follow', async () => {
  const followScopesV2 = vi.fn(async () => [
    {
      botId: 'bot-1',
      sessionIds: ['plain-follow'],
      delegatedSessionIds: [],
      attachedSessionIds: ['attached-task'],
    },
  ]);
  (window as unknown as {
    electronAPI: { localDb: { bots: { workbench: { followScopesV2?: typeof followScopesV2 } } } };
  }).electronAPI.localDb.bots.workbench.followScopesV2 = followScopesV2;

  const attachedTask = session({ id: 'attached-task' });
  const plainFollowTask = session({ id: 'plain-follow' });

  await act(async () => {
    render(<Row session={attachedTask} />);
  });
  expect(followScopesV2).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('bot-follow-mark').getAttribute('aria-label')).toBe('bots.workbench.ownedMark:Dash');

  const { result } = renderHook(() => ({
    attached: useSessionAttachedBot(attachedTask),
    plainAttached: useSessionAttachedBot(plainFollowTask),
    index: useTaskCreatorIndex(),
    options: useTaskCreatorOptions(),
  }));
  await act(async () => {});

  expect(result.current.attached?.id).toBe('bot-1');
  expect(result.current.plainAttached).toBeNull();
  const dashKey = taskBotKey({ id: 'bot-1' });
  expect(result.current.options.map((o) => o.filterKey)).toContain(dashKey);
  expect(matchesTaskCreators(attachedTask, [dashKey], result.current.index)).toBe(true);
  expect(matchesTaskCreators(attachedTask, 'none', result.current.index)).toBe(false);
  expect(matchesTaskCreators(plainFollowTask, [dashKey], result.current.index)).toBe(false);
  expect(matchesTaskCreators(plainFollowTask, 'none', result.current.index)).toBe(true);
});
