// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupTaskCardView } from '../../../../shared/botGroupChat';
import { EMPTY_COMPANION_CLOUD_SNAPSHOT, type CompanionCloudSnapshot } from '../../../../shared/companionCloud';

const stores = vi.hoisted(() => ({ profileIds: ['bot-a'] as string[], cloud: null as CompanionCloudSnapshot | null }));
vi.mock('../botStore', () => ({ useBotProfiles: () => stores.profileIds.map((id) => ({ id })) }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => stores.cloud }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.replace('bots.groupChat.task.state.', 'state:') }),
}));
vi.mock('../BotCollaborationCard', () => ({
  BotTaskCard: ({ sessionId, inset, surface }: { sessionId?: string; inset?: boolean; surface?: string }) => (
    <span data-testid="live-card" data-surface={surface ?? (inset ? 'inset' : 'plain')}>live:{sessionId}</span>
  ),
}));

const nav = vi.hoisted(() => ({ navigate: vi.fn(), pin: vi.fn(), route: vi.fn(async (id: string) => `/cc-agent/${id}`) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => nav.navigate }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: { pinSessionOrigin: nav.pin } }));
vi.mock('@/lib/orcaSessionIdentity', () => ({ resolveSessionRoute: nav.route }));

import { BotGroupLiveTaskCard, BotGroupMessageTasks, BotGroupTaskCard } from '../BotGroupTaskCard';

const task = (state: BotGroupTaskCardView['state'], summary?: string): BotGroupTaskCardView => ({
  meta: { v: 1, role: 'delegation-request', delegationId: 'task-1', fromBotId: 'bot-a', fromBotName: 'LiZi', toBotId: null,
    toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-1', objective: 'Write the launch post' },
  state, title: 'Launch post', ...(summary ? { summary } : {}),
});

afterEach(() => {
  cleanup();
  stores.profileIds = ['bot-a'];
  stores.cloud = EMPTY_COMPANION_CLOUD_SNAPSHOT;
});
stores.cloud = EMPTY_COMPANION_CLOUD_SNAPSHOT;

const homedOn = (homeDeviceId: string): CompanionCloudSnapshot => ({
  ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true, selfDeviceId: 'this-desktop',
  actors: [{ id: 'actor-a', externalId: 'bot-a', name: 'LiZi', avatar: null, homeDeviceId }],
});

describe('BotGroupTaskCard', () => {
  it('shows another owner\'s task as the posted snapshot: title and state', () => {
    render(<BotGroupTaskCard task={task('completed')} owned={false} botId="bot-b" />);
    const card = screen.getByTestId('bot-group-task');
    expect(card.dataset.state).toBe('completed');
    expect(card.textContent).toContain('Launch post');
    expect(card.textContent).toContain('state:completed');
    expect(screen.queryByTestId('live-card')).toBeNull();
  });

  it('shows what a waiting task asks for', () => {
    render(<BotGroupTaskCard task={task('waiting', 'Which audience?')} owned={false} botId="bot-b" />);
    expect(screen.getByTestId('bot-group-task').textContent).toContain('state:waiting · Which audience?');
  });

  it('shows my own teammate\'s task as the live background-task card, read through the group lane', () => {
    render(<BotGroupTaskCard task={task('started')} owned botId="bot-a" />);
    expect(screen.getByTestId('live-card').textContent).toBe('live:group-lane');
    expect(screen.getByTestId('bot-group-task').textContent).not.toContain('state:started');
  });

  it('shows my own teammate\'s task live on its home computer', () => {
    stores.cloud = homedOn('this-desktop');
    render(<BotGroupTaskCard task={task('started')} owned botId="bot-a" />);
    expect(screen.getByTestId('live-card')).toBeTruthy();
  });

  it('shows my own teammate\'s task as the snapshot on another of my computers: it runs on its home', () => {
    stores.cloud = homedOn('home-desktop');
    render(<BotGroupTaskCard task={task('started')} owned botId="bot-a" />);
    expect(screen.queryByTestId('live-card')).toBeNull();
    expect(screen.getByTestId('bot-group-task').textContent).toContain('Launch post');
    cleanup();
    stores.cloud = EMPTY_COMPANION_CLOUD_SNAPSHOT;
    stores.profileIds = [];
    render(<BotGroupTaskCard task={task('started')} owned botId="bot-a" />);
    expect(screen.queryByTestId('live-card')).toBeNull();
    cleanup();
    stores.profileIds = ['bot-a'];
    stores.cloud = { ...EMPTY_COMPANION_CLOUD_SNAPSHOT, demotedBotIds: ['bot-a'] };
    render(<BotGroupTaskCard task={task('started')} owned botId="bot-a" />);
    expect(screen.queryByTestId('live-card')).toBeNull();
  });
});

describe('BotGroupLiveTaskCard', () => {
  const live = { taskId: 'task-1', deviceId: 'other-mac', title: 'Fix login', state: 'waiting' as const, requesterName: 'Ann', botName: 'Cindy' };
  it.each([[true, false], [true, true], [false, true]])('opens the task only for its owner (owner: %s, here: %s)', async (openable, here) => {
    nav.navigate.mockClear(); nav.pin.mockClear();
    render(<BotGroupLiveTaskCard task={{ ...live, ...(openable ? { openable } : {}), ...(here ? { here } : {}) }} />);
    expect(screen.getByTestId('bot-group-live-task').textContent).toContain('Fix login');
    const button = screen.queryByRole('button', { name: 'bots.groupChat.task.open' });
    if (!openable) { expect(button).toBeNull(); return; }
    fireEvent.click(button!);
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/cc-agent/task-1'));
    if (here) expect(nav.pin).not.toHaveBeenCalled();
    else expect(nav.pin).toHaveBeenCalledWith('other-mac', 'task-1');
  });

  it('shows where the task stopped after its state', () => {
    render(<BotGroupLiveTaskCard task={{ ...live, state: 'idle', summary: 'Preflight failed' }} />);
    expect(screen.getByTitle('bots.groupChat.task.askedBy · bots.groupChat.task.live.idle · Preflight failed')).toBeTruthy();
  });

  it('renders compact live task cards with matching status for non-owners (non-clickable) and owners (clickable)', async () => {
    nav.navigate.mockClear(); nav.pin.mockClear();
    const compact = {
      taskId: 'task-compact-1',
      deviceId: 'other-mac',
      title: '龙虾应用跳链方案',
      state: 'running' as const,
      requesterName: '',
      botName: '应用大师',
      presentation: 'compact' as const,
    };
    const { rerender } = render(<BotGroupLiveTaskCard task={compact} />);
    const readonlyCard = screen.getByTestId('bot-group-live-task');
    expect(readonlyCard.dataset.presentation).toBe('compact');
    expect(readonlyCard.dataset.state).toBe('running');
    expect(readonlyCard.textContent).toContain('龙虾应用跳链方案');
    expect(readonlyCard.textContent).toContain('chat.botStartedTasks.status.running');
    expect(screen.queryByRole('button')).toBeNull();

    rerender(<BotGroupLiveTaskCard task={{ ...compact, state: 'waiting', openable: true, here: false }} />);
    const ownerCard = screen.getByTestId('bot-group-live-task');
    expect(ownerCard.textContent).toContain('chat.botStartedTasks.status.needsAction');
    const button = screen.getByRole('button', { name: 'bots.groupChat.task.open' });
    fireEvent.click(button);
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/cc-agent/task-compact-1'));
    expect(nav.pin).toHaveBeenCalledWith('other-mac', 'task-compact-1');
  });

  it('renders multiple public task entries alongside deduplicated owner-only private task entries', async () => {
    nav.navigate.mockClear(); nav.pin.mockClear();
    render(
      <BotGroupMessageTasks
        groupId="group-1"
        liveTasks={[
          { ...live, taskId: 'task-1', title: 'Fix login', openable: true, here: true },
          { ...live, taskId: 'task-2', title: 'Update docs', state: 'running', openable: true, here: true },
        ]}
        process={{
          groupId: 'group-1',
          executionId: 'exec-1',
          sessionId: 'lane-1',
          clientId: 'client-1',
          startedTasks: [
            { taskId: 'task-1' },
            { taskId: 'private-task-3', deviceId: 'remote-mac' },
          ],
        }}
      />,
    );
    expect(screen.getAllByTestId('bot-group-live-task')).toHaveLength(2);
    const privateEntries = screen.getAllByTestId('bot-group-private-task');
    expect(privateEntries).toHaveLength(1);
    fireEvent.click(privateEntries[0]!.querySelector('button')!);
    await waitFor(() => expect(nav.navigate).toHaveBeenCalledWith('/cc-agent/private-task-3'));
    expect(nav.pin).toHaveBeenCalledWith('remote-mac', 'private-task-3');
  });

  it('uses inset surface by default inside bubbles and elevated bordered surface outside bubbles', () => {
    const { rerender } = render(
      <>
        <BotGroupTaskCard task={task('started')} owned botId="bot-a" />
        <BotGroupTaskCard task={task('completed')} owned={false} botId="bot-b" />
        <BotGroupMessageTasks
          groupId="group-1"
          liveTasks={[{ ...live, taskId: 'task-1', title: 'Fix login', openable: true, here: true }]}
          process={{
            groupId: 'group-1',
            executionId: 'exec-1',
            sessionId: 'lane-1',
            clientId: 'client-1',
            startedTasks: [{ taskId: 'private-task-3', deviceId: 'remote-mac' }],
          }}
        />
      </>,
    );
    expect(screen.getByTestId('live-card').dataset.surface).toBe('inset');
    for (const card of [
      screen.getAllByTestId('bot-group-task')[1]!,
      screen.getByTestId('bot-group-live-task'),
      screen.getByTestId('bot-group-private-task'),
    ]) {
      expect(card.className).toContain('bg-[var(--surface)]');
      expect(card.className).not.toContain('bg-[var(--surface-elevated)]');
    }

    rerender(
      <>
        <BotGroupTaskCard task={task('started')} owned botId="bot-a" inset={false} />
        <BotGroupTaskCard task={task('completed')} owned={false} botId="bot-b" inset={false} />
        <BotGroupMessageTasks
          groupId="group-1"
          inset={false}
          liveTasks={[{ ...live, taskId: 'task-1', title: 'Fix login', openable: true, here: true }]}
          process={{
            groupId: 'group-1',
            executionId: 'exec-1',
            sessionId: 'lane-1',
            clientId: 'client-1',
            startedTasks: [{ taskId: 'private-task-3', deviceId: 'remote-mac' }],
          }}
        />
      </>,
    );
    expect(screen.getByTestId('live-card').dataset.surface).toBe('elevated');
    for (const card of [
      screen.getAllByTestId('bot-group-task')[1]!,
      screen.getByTestId('bot-group-live-task'),
      screen.getByTestId('bot-group-private-task'),
    ]) {
      expect(card.className).toContain('bg-[var(--surface-elevated)]');
      expect(card.className).toContain('border-[var(--border-default)]');
      expect(card.className).not.toContain('bg-[var(--surface)]');
    }
  });
});
