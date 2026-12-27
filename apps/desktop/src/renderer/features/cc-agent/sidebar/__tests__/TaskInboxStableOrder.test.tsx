// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { AgentIslandSessionActivity } from '@/../shared/agentIsland';

const local = vi.hoisted(() => {
  const listeners = new Set<(list: unknown[]) => void>();
  Object.assign(window, {
    electronAPI: {
      agentIsland: {
        onSessionActivity: (listener: (list: unknown[]) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
  return { push: (list: unknown[]) => listeners.forEach((listener) => listener(list)) };
});
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'test', dataOwnerGeneration: 1 }) }));
vi.mock('@/contexts/PrRefsContext', () => ({ useLocalPrAuthAlerts: () => ({}) }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/features/cc-agent/GithubAccountCard', () => ({ GithubAccountCard: () => null }));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  useActiveFollowUpSessions: (sessions: readonly Session[]) => new Set(sessions),
  scheduleFocusPath: () => '',
}));
vi.mock('../SectionCollapse', () => ({ SectionCollapse: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../SessionEntryList', () => ({
  SessionEntryRows: ({ entries }: { entries: { session: Session }[] }) => <div data-testid="row">{entries[0].session.id}</div>,
}));
vi.mock('@/lib/sessionService', () => ({ patchMeta: vi.fn() }));
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetAgentIslandActivityForTests, useAgentIslandActivityMap } from '@/state/agentIslandActivity';
import { TaskInbox } from '../TaskInbox';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * MINUTE).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
  remoteProjectsStore.clear();
  __resetAgentIslandActivityForTests();
  vi.useRealTimers();
});

function task(id: string, patch: Partial<Session>): Session {
  return {
    id, title: id, status: 'active', createdAt: ago(600), userSendAt: ago(500), updatedAt: ago(1), inboxHandledAt: null, ...patch,
  } as Session;
}

function Inbox({ sessions }: { sessions: Session[] }) {
  const running = new Set([...useAgentIslandActivityMap()]
    .flatMap(([id, activity]) => activity.phase === 'running' ? [id] : []));
  return <TaskInbox sessions={sessions}
    priorityContext={{ runningSessionIds: running, attentionSessionIds: new Set() }}
    runningSessionIds={running} attachedSessionIds={new Set()} notifications={new Set()}
    onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />;
}

function show(sessions: Session[]) {
  const view = render(<Inbox sessions={sessions} />);
  return {
    update: (next: Session[]) => view.rerender(<Inbox sessions={next} />),
    ids: () => {
      const [pending, working] = Array.from(view.container.querySelectorAll('section'), (section) =>
        Array.from(section.querySelectorAll('[data-testid="row"]'), (row) => row.textContent));
      return { pending, working };
    },
  };
}

const sources = {
  local: {
    patch: {},
    push: (id: string, activity: Partial<AgentIslandSessionActivity>) =>
      act(() => local.push([{ sessionId: id, attention: false, ...activity }])),
  },
  remote: {
    patch: { deviceLinkDeviceId: 'studio', deviceLinkConnectionStatus: 'connected' } as Partial<Session>,
    push: (id: string, activity: Partial<AgentIslandSessionActivity>) =>
      act(() => applyRemoteSessionActivity('studio', { sessionId: id, attention: false, ...activity })),
  },
};

it.each(['local', 'remote'] as const)('moves a %s task to Working while a follow-up runs and back to the same place when it ends', (source) => {
  const { patch, push } = sources[source];
  const first = task('first', { ...patch, lastActivityAt: ago(30) });
  const second = task('second', { ...patch, lastActivityAt: ago(60) });
  const third = task('third', { ...patch, lastActivityAt: ago(70) });
  const watched = task('watched', { ...patch, lastActivityAt: ago(40), inboxHandledAt: ago(35) });
  const quiet = task('quiet', { ...patch, lastActivityAt: ago(90), inboxHandledAt: ago(80) });
  const view = show([first, second, third, watched, quiet]);
  const settled = { pending: ['first', 'second', 'third'], working: ['watched', 'quiet'] };
  expect(view.ids()).toEqual(settled);

  push('second', { phase: 'running', startedAtMs: NOW });
  expect(view.ids()).toEqual({ pending: ['first', 'third'], working: ['watched', 'second', 'quiet'] });
  push('second', { phase: 'completed' });
  expect(view.ids()).toEqual(settled);

  push('quiet', { phase: 'running', startedAtMs: NOW });
  expect(view.ids()).toEqual(settled);
  push('quiet', { phase: 'completed' });
  expect(view.ids()).toEqual(settled);

  view.update([first, { ...second, lastActivityAt: ago(0) }, third, watched, quiet]);
  expect(view.ids()).toEqual({ ...settled, pending: ['second', 'first', 'third'] });
});

it('orders a silent automation by when it was created instead of moving it up after every run', () => {
  const silent = task('silent', { createdAt: ago(300), userSendAt: null, lastActivityAt: null, updatedAt: ago(0) });
  const recent = task('recent', { lastActivityAt: ago(120) });
  expect(show([silent, recent]).ids().pending).toEqual(['recent', 'silent']);
});
