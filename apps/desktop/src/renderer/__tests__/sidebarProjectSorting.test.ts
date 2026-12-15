import { describe, expect, it } from 'vitest';

import {
  sortProjectsForSidebar,
  sortSessionsForSidebar,
} from '@/features/cc-agent/lib/sidebarProjectSorting';
import { advanceViewedPriorityHold, buildMainListEntries, type MainListPriorityContext } from '@/features/cc-agent/lib/mainListModel';
import { LIVE_TASK_PRIORITY } from '../../shared/liveTaskPriority';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import type { ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import type { Session } from '@/lib/ccAgent.types';

function session(partial: Partial<Session>): Session {
  const updatedAt = partial.updatedAt ?? '2026-01-01T00:00:00.000Z';
  return {
    id: partial.id ?? 's',
    userId: 'u',
    title: partial.title ?? 'session',
    workingDir: partial.workingDir ?? '/repo',
    workspaceKind: partial.workspaceKind ?? 'project',
    model: 'm',
    effort: 'medium' as Session['effort'],
    permissionMode: 'default' as Session['permissionMode'],
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: 'userSendAt' in partial ? (partial.userSendAt ?? null) : updatedAt,
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    extraDirs: [],
    createdAt: partial.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt,
    _count: partial._count,
  };
}

function project(
  partial: Partial<ProjectNode> & Pick<ProjectNode, 'workingDir' | 'displayName'>,
): ProjectNode {
  const projectKey = partial.projectKey ?? `local:${partial.workingDir}`;
  return {
    projectKey,
    scope: partial.scope ?? 'local',
    remoteHostId: partial.remoteHostId ?? null,
    deviceLinkDeviceId: partial.deviceLinkDeviceId ?? null,
    deviceLinkDeviceName: partial.deviceLinkDeviceName ?? null,
    deviceLinkConnectionStatus: partial.deviceLinkConnectionStatus ?? null,
    segments: 1,
    sessions: [],
    latestActivityAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('sidebar project sorting', () => {
  it('sorts creation times once per task plus the first task per project without reusing stale dates', () => {
    let reads = 0;
    const projects = [3, 1, 5, 2, 4].map((day) => project({
      workingDir: '/' + day, displayName: String(day),
      sessions: Array.from({ length: 10 }, (_, index) => {
        const row = session({ id: day + '-' + index });
        let value = new Date(Date.UTC(2026, 0, day, index)).toISOString();
        Object.defineProperty(row, 'createdAt', {
          get: () => { reads++; return value; },
          set: (next: string) => { value = next; },
        });
        return row;
      }),
    }));
    const sorted = sortProjectsForSidebar(projects, 'created', []);
    expect(sorted.map((p) => p.displayName)).toEqual(['5', '4', '3', '2', '1']);
    const taskCount = projects.reduce((sum, p) => sum + p.sessions.length, 0);
    expect(reads).toBeLessThanOrEqual(taskCount + projects.length);
    expect(projects[1].sessions[0].id).toBe('1-0');
    projects[1].sessions[0].createdAt = '2030-01-01T00:00:00Z';
    expect(sortProjectsForSidebar(projects, 'created', [])[0].displayName).toBe('1');
  });

  it('keeps live recency project ordering under manual task sorting', () => {
    const idle = project({
      workingDir: '/idle', displayName: 'idle',
      sessions: [session({ id: 'idle-1', updatedAt: '2026-01-05T00:00:00Z' })],
    });
    const running = project({
      workingDir: '/running', displayName: 'running',
      sessions: [session({ id: 'run-1', updatedAt: '2026-01-01T00:00:00Z' })],
    });
    const context: MainListPriorityContext = {
      runningSessionIds: new Set(['run-1']),
      runningActivityAtByRow: new Map([[':run-1', Date.parse('2030-01-01T00:00:00Z')]]),
      attentionSessionIds: new Set<string>(),
    };
    const sorted = sortProjectsForSidebar([idle, running], 'manual', [], 'activity', '', context, {});
    expect(sorted.map((entry) => entry.displayName)).toEqual(['running', 'idle']);
  });

  it('applies the saved manual session order to the rail projection', () => {
    const a = session({ id: 'a', updatedAt: '2026-01-03T00:00:00Z' });
    const b = session({ id: 'b', updatedAt: '2026-01-02T00:00:00Z' });
    const c = session({ id: 'c', updatedAt: '2026-01-01T00:00:00Z' });
    const node = project({ workingDir: '/repo', displayName: 'repo', sessions: [a, b, c] });
    const sorted = sortProjectsForSidebar([node], 'manual', [], 'activity', '', undefined, {
      'local:/repo': [':c', ':a', ':b'],
    });
    expect(sorted[0]?.sessions.map((entry) => entry.id)).toEqual(['c', 'a', 'b']);
  });

  it('preserves the zero-time tie break for empty projects, invalid and pre-epoch dates', () => {
    const empty = project({ workingDir: '/empty', displayName: 'empty' });
    const invalid = project({
      workingDir: '/invalid', displayName: 'invalid', sessions: [session({ id: 'b', createdAt: 'invalid' })],
    });
    const early = project({
      workingDir: '/early', displayName: 'early', sessions: [session({ id: 'a', createdAt: '1960-01-01T00:00:00Z' })],
    });
    expect(sortProjectsForSidebar([invalid, early, empty], 'created', [])).toEqual([empty, early, invalid]);
  });

  it('retains an unchanged project through sidebar and main-list sorting but applies a changed order', () => {
    const older = session({ id: 'older', updatedAt: '2026-01-01T00:00:00Z' });
    const newer = session({ id: 'newer', updatedAt: '2026-01-02T00:00:00Z' });
    const node = project({ workingDir: '/repo', displayName: 'repo', sessions: [newer, older] });
    const sorted = sortProjectsForSidebar([node], 'recency', []);
    expect(sorted[0]).toBe(node);
    const entries = buildMainListEntries({
      projects: sorted, dialogues: [], unclassified: [], groupBy: 'project',
      groupDialogue: false, sortBy: 'recency', manualProjectOrder: [],
    });
    expect(entries[0].kind).toBe('project');
    if (entries[0].kind !== 'project') throw new Error('Missing project');
    expect(entries[0].project).toBe(node);
    const reversed = { ...node, sessions: [older, newer] };
    const changed = buildMainListEntries({
      projects: [reversed], dialogues: [], unclassified: [], groupBy: 'project',
      groupDialogue: false, sortBy: 'recency', manualProjectOrder: [],
    });
    expect(changed[0].kind).toBe('project');
    if (changed[0].kind !== 'project') throw new Error('Missing project');
    expect(changed[0].project.sessions).toEqual([newer, older]);
    expect(reversed.sessions).toEqual([older, newer]);
  });

  it('applies manual project order with unranked projects after ranked projects', () => {
    const sorted = sortProjectsForSidebar(
      [
        project({ workingDir: '/p/alpha', displayName: 'alpha' }),
        project({ workingDir: '/p/beta', displayName: 'beta' }),
        project({ workingDir: '/p/gamma', displayName: 'gamma' }),
      ],
      'recency',
      ['local:/p/gamma', 'local:/p/alpha'],
      'custom',
    );

    expect(sorted.map((p) => p.workingDir)).toEqual(['/p/gamma', '/p/alpha', '/p/beta']);
  });

  it('applies a stored Windows order to persistent representatives with different casing', () => {
    const sorted = sortProjectsForSidebar(
      [
        project({ workingDir: 'd:/école/alpha', displayName: 'alpha' }),
        project({ workingDir: 'd:/école/beta', displayName: 'beta' }),
      ],
      'recency',
      ['local:D:/École/BETA', 'local:D:/École/ALPHA'],
      'custom',
      'win32',
    );

    expect(sorted.map((p) => p.workingDir)).toEqual(['d:/école/beta', 'd:/école/alpha']);
  });

  it('uses userSendAt as the sort clock, ignoring later updatedAt bumps', () => {
    const earlierSend = session({
      id: 'earlier-send',
      userSendAt: '2026-01-05T00:00:00.000Z',
      updatedAt: '2026-01-06T00:00:00.000Z',
    });
    const laterSend = session({
      id: 'later-send',
      userSendAt: '2026-01-10T00:00:00.000Z',
      updatedAt: '2026-01-20T00:00:00.000Z',
    });

    expect(sessionActivityMs(earlierSend)).toBeLessThan(sessionActivityMs(laterSend));
    expect(sessionActivityMs(laterSend)).toBe(new Date('2026-01-10T00:00:00.000Z').getTime());
  });

  it('falls back to updatedAt when userSendAt is null', () => {
    const noSend = session({
      id: 'no-send',
      userSendAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const withSend = session({
      id: 'with-send',
      userSendAt: '2026-01-08T00:00:00.000Z',
      updatedAt: '2026-01-09T00:00:00.000Z',
    });

    expect(sessionActivityMs(noSend)).toBe(new Date('2026-01-01T00:00:00.000Z').getTime());
    expect(sessionActivityMs(noSend)).toBeLessThan(sessionActivityMs(withSend));
  });

  it('keeps the incoming session order for every remaining sort mode', () => {
    const a = session({ id: 'a', userSendAt: '2026-01-10T00:00:00.000Z' });
    const b = session({ id: 'b', userSendAt: '2026-01-05T00:00:00.000Z' });
    expect(sortSessionsForSidebar([a, b], 'recency').map((s) => s.id)).toEqual(['a', 'b']);
    expect(sortSessionsForSidebar([b, a], 'priority').map((s) => s.id)).toEqual(['b', 'a']);
  });
});

it('sorts project-panel tasks by creation time, with stable ties and no activity fallback', () => {
  const old = session({ id: 'old', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z' });
  const a = session({ id: 'a', createdAt: '2026-02-01T00:00:00Z' });
  const b = session({ id: 'b', createdAt: a.createdAt });
  const invalid = session({ id: 'invalid', createdAt: 'invalid', updatedAt: '2026-09-09T00:00:00Z' });
  const input = [old, b, invalid, a];
  expect(sortSessionsForSidebar(input, 'created').map((s) => s.id)).toEqual(['a', 'b', 'old', 'invalid']);
  expect(input.map((s) => s.id)).toEqual(['old', 'b', 'invalid', 'a']);
});


it.each(['activity', 'custom'] as const)('keeps collapsed and expanded project ordering consistent for %s order', (projectOrder) => {
  const older = project({
    workingDir: '/older', displayName: 'older',
    sessions: [session({ id: 'older', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z' })],
  });
  const newer = project({
    workingDir: '/newer', displayName: 'newer',
    sessions: [session({ id: 'newer', createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' })],
  });
  const projects = [older, newer];
  const manualOrder = [older.projectKey, newer.projectKey];
  const collapsed = sortProjectsForSidebar(projects, 'created', manualOrder, projectOrder);
  const expanded = buildMainListEntries({
    projects, dialogues: [], groupBy: 'project', groupDialogue: false,
    sortBy: 'created', projectOrder, manualProjectOrder: manualOrder,
  });
  const keys = collapsed.map((item) => item.projectKey);
  expect(keys).toEqual(projectOrder === 'custom' ? manualOrder : [...manualOrder].reverse());
  expect(keys).toEqual(expanded.map((entry) => entry.kind === 'project' ? entry.project.projectKey : 'unexpected'));
});

function projectKeys(projects: readonly { projectKey: string }[]): string[] {
  return projects.map((item) => item.projectKey);
}

it('sorts project-panel children by priority without changing manual project order', () => {
  const idle = session({ id: 'idle', userSendAt: '2026-03-01T00:00:00Z' });
  const running = session({ id: 'running', userSendAt: '2026-01-01T00:00:00Z' });
  const waiting = session({ id: 'waiting', userSendAt: '2026-02-01T00:00:00Z' });
  const first = project({ workingDir: '/first', displayName: 'first', sessions: [idle, running, waiting] });
  const second = project({ workingDir: '/second', displayName: 'second' });
  const context: MainListPriorityContext = {
    runningSessionIds: new Set(['running']),
    attentionSessionIds: new Set(['waiting']),
    waitingSessionIds: new Set(['waiting']),
  };
  const sorted = sortProjectsForSidebar(
    [first, second], 'priority', [first.projectKey, second.projectKey], 'custom', '', context,
  );
  expect(sorted.map((item) => item.projectKey)).toEqual([first.projectKey, second.projectKey]);
  expect(sorted[0].sessions.map((item) => item.id)).toEqual(['waiting', 'running', 'idle']);
  expect(first.sessions.map((item) => item.id)).toEqual(['idle', 'running', 'waiting']);
  expect(sortProjectsForSidebar(
    [first], 'priority', [], 'activity', '', { ...context, runningSessionIds: new Set() },
  )[0].sessions.map((item) => item.id)).toEqual(['waiting', 'idle', 'running']);
});

function expandedProjectKeys(
  projects: ProjectNode[],
  sortBy: 'priority' | 'recency' | 'created',
  projectOrder: 'activity' | 'custom',
  manualOrder: readonly string[],
  priorityContext?: MainListPriorityContext,
): string[] {
  return buildMainListEntries({
    projects,
    dialogues: [],
    groupBy: 'project',
    groupDialogue: false,
    sortBy,
    projectOrder,
    manualProjectOrder: manualOrder,
    priorityContext,
  }).map((entry) => (entry.kind === 'project' ? entry.project.projectKey : 'unexpected'));
}

it('orders collapsed projects with the same priority context as the expanded list', () => {
  const newer = project({
    workingDir: '/synthetic/newer',
    displayName: 'newer',
    sessions: [session({ id: 'newer', updatedAt: '2026-03-02T00:00:00.000Z', userSendAt: '2026-03-02T00:00:00.000Z' })],
  });
  const waiting = project({
    workingDir: '/synthetic/waiting',
    displayName: 'waiting',
    sessions: [session({ id: 'waiting', updatedAt: '2026-01-01T00:00:00.000Z', userSendAt: '2026-01-01T00:00:00.000Z' })],
  });
  const unread = project({
    workingDir: '/synthetic/unread',
    displayName: 'unread',
    sessions: [session({ id: 'unread', updatedAt: '2026-02-01T00:00:00.000Z', userSendAt: '2026-02-01T00:00:00.000Z' })],
  });
  const running = project({
    workingDir: '/synthetic/running',
    displayName: 'running',
    sessions: [session({ id: 'running', updatedAt: '2026-04-01T00:00:00.000Z', userSendAt: '2026-04-01T00:00:00.000Z' })],
  });
  const projects = [newer, waiting, unread, running];
  const inputKeys = projectKeys(projects);
  const ctx: MainListPriorityContext = {
    runningSessionIds: new Set(['running']),
    attentionSessionIds: new Set(['waiting', 'unread']),
    waitingSessionIds: new Set(['waiting']),
  };
  const collapsed = sortProjectsForSidebar(projects, 'priority', [], 'activity', '', ctx);
  expect(projectKeys(collapsed)).toEqual(['local:/synthetic/waiting', 'local:/synthetic/unread', 'local:/synthetic/running', 'local:/synthetic/newer']);
  expect(projectKeys(collapsed)).toEqual(expandedProjectKeys(projects, 'priority', 'activity', [], ctx));
  expect(projectKeys(projects)).toEqual(inputKeys);

  const manual = ['local:/synthetic/newer', 'local:/synthetic/waiting', 'local:/synthetic/unread', 'local:/synthetic/running'];
  const custom = sortProjectsForSidebar(projects, 'priority', manual, 'custom', '', ctx);
  expect(projectKeys(custom)).toEqual(manual);
  expect(projectKeys(custom)).toEqual(expandedProjectKeys(projects, 'priority', 'custom', manual, ctx));

  const byRecency = sortProjectsForSidebar(projects, 'recency', [], 'activity', '', ctx);
  expect(projectKeys(byRecency)).toEqual(inputKeys);
  const byCreated = sortProjectsForSidebar(projects, 'created', [], 'activity', '', ctx);
  expect(projectKeys(byCreated)).toEqual(expandedProjectKeys(projects, 'created', 'activity', []));
});

it('keeps a held unread project ahead of newer idle work and uses recently viewed time within rest', () => {
  const held = project({
    workingDir: '/held',
    displayName: 'held',
    sessions: [session({ id: 'held', updatedAt: '2026-01-01T00:00:00.000Z', userSendAt: '2026-01-01T00:00:00.000Z' })],
  });
  const fresh = project({
    workingDir: '/fresh',
    displayName: 'fresh',
    sessions: [session({ id: 'fresh', updatedAt: '2026-04-01T00:00:00.000Z', userSendAt: '2026-04-01T00:00:00.000Z' })],
  });
  const viewed = project({
    workingDir: '/viewed',
    displayName: 'viewed',
    sessions: [session({ id: 'viewed', updatedAt: '2026-01-02T00:00:00.000Z', userSendAt: '2026-01-02T00:00:00.000Z' })],
  });
  const quiet = project({
    workingDir: '/quiet',
    displayName: 'quiet',
    sessions: [session({ id: 'quiet', updatedAt: '2026-03-01T00:00:00.000Z', userSendAt: '2026-03-01T00:00:00.000Z' })],
  });
  const projects = [fresh, quiet, viewed, held];
  const ctx: MainListPriorityContext = {
    runningSessionIds: new Set(),
    attentionSessionIds: new Set(),
    heldPriorityRanks: new Map([['held', LIVE_TASK_PRIORITY.unread]]),
    recentlyViewedAtMs: new Map([['viewed', Date.parse('2026-05-01T00:00:00.000Z')]]),
  };
  const collapsed = sortProjectsForSidebar(projects, 'priority', [], 'activity', '', ctx);
  expect(projectKeys(collapsed)).toEqual(['local:/held', 'local:/viewed', 'local:/fresh', 'local:/quiet']);
  expect(projectKeys(collapsed)).toEqual(expandedProjectKeys(projects, 'priority', 'activity', [], ctx));
});

it('keeps one recently viewed timestamp after the hold is committed', () => {
  const natural = {
    runningSessionIds: new Set<string>(),
    attentionSessionIds: new Set(['leaving']),
  };
  const switched = advanceViewedPriorityHold(
    {
      prevViewedId: 'leaving',
      heldPriorityRanks: new Map([['leaving', LIVE_TASK_PRIORITY.unread]]),
      recentlyViewedAtMs: new Map(),
    },
    'next',
    natural,
    1_700_000_000_000,
  );
  expect(switched.recentlyViewedAtMs.get('leaving')).toBe(1_700_000_000_000);
  expect(switched.heldPriorityRanks.has('leaving')).toBe(false);
  expect(switched.prevViewedId).toBe('next');
  const again = advanceViewedPriorityHold(
    {
      prevViewedId: switched.prevViewedId,
      heldPriorityRanks: new Map(switched.heldPriorityRanks),
      recentlyViewedAtMs: new Map(switched.recentlyViewedAtMs),
    },
    'next',
    natural,
    1_800_000_000_000,
  );
  expect(again.recentlyViewedAtMs.get('leaving')).toBe(1_700_000_000_000);
  const running = advanceViewedPriorityHold(
    {
      prevViewedId: 'running-task',
      heldPriorityRanks: new Map([['running-task', LIVE_TASK_PRIORITY.unread]]),
      recentlyViewedAtMs: new Map(),
    },
    'running-task',
    { runningSessionIds: new Set(['running-task']), attentionSessionIds: new Set(['running-task']) },
    1_700_000_000_000,
  );
  expect(running.heldPriorityRanks.get('running-task')).toBe(LIVE_TASK_PRIORITY.running);
});

it('promotes actively progressing running tasks and projects in recency sort when runningActivityAtByRow is newer', () => {
  const idleProject = project({
    workingDir: '/idle-project',
    displayName: 'idle-project',
    sessions: [
      session({ id: 'idle-new', updatedAt: '2026-04-02T00:00:00.000Z', userSendAt: '2026-04-02T00:00:00.000Z' }),
    ],
  });
  const runningProject = project({
    workingDir: '/running-project',
    displayName: 'running-project',
    sessions: [
      session({ id: 'sibling-newer', updatedAt: '2026-04-01T12:00:00.000Z', userSendAt: '2026-04-01T12:00:00.000Z' }),
      session({ id: 'long-running', updatedAt: '2026-01-01T00:00:00.000Z', userSendAt: '2026-01-01T00:00:00.000Z' }),
    ],
  });
  const ctx: MainListPriorityContext = {
    runningSessionIds: new Set(['long-running']),
    attentionSessionIds: new Set(),
    runningActivityAtByRow: new Map([[':long-running', Date.parse('2026-04-03T00:00:00.000Z')]]),
  };

  const sorted = sortProjectsForSidebar([idleProject, runningProject], 'recency', [], 'activity', '', ctx);
  expect(projectKeys(sorted)).toEqual(['local:/running-project', 'local:/idle-project']);
  expect(sorted[0].sessions.map((item) => item.id)).toEqual(['long-running', 'sibling-newer']);
  expect(projectKeys(sorted)).toEqual(expandedProjectKeys([idleProject, runningProject], 'recency', 'activity', [], ctx));
});

it('preserves empty persistent project recency when another project receives a live running boost', () => {
  const recentEmptyProject = project({
    workingDir: '/recent-empty',
    displayName: 'recent-empty',
    latestActivityAt: '2026-04-04T00:00:00.000Z',
    sessions: [],
  });
  const olderIdleProject = project({
    workingDir: '/older-idle',
    displayName: 'older-idle',
    latestActivityAt: '2026-04-02T00:00:00.000Z',
    sessions: [
      session({ id: 'idle-task', updatedAt: '2026-04-02T00:00:00.000Z', userSendAt: '2026-04-02T00:00:00.000Z' }),
    ],
  });
  const boostedRunningProject = project({
    workingDir: '/boosted-running',
    displayName: 'boosted-running',
    latestActivityAt: '2026-04-01T00:00:00.000Z',
    sessions: [
      session({ id: 'run-task', updatedAt: '2026-04-01T00:00:00.000Z', userSendAt: '2026-04-01T00:00:00.000Z' }),
    ],
  });
  const ctx: MainListPriorityContext = {
    runningSessionIds: new Set(['run-task']),
    attentionSessionIds: new Set(),
    runningActivityAtByRow: new Map([[':run-task', Date.parse('2026-04-03T00:00:00.000Z')]]),
  };

  const sorted = sortProjectsForSidebar(
    [recentEmptyProject, olderIdleProject, boostedRunningProject],
    'recency',
    [],
    'activity',
    '',
    ctx,
  );
  expect(projectKeys(sorted)).toEqual([
    'local:/recent-empty',
    'local:/boosted-running',
    'local:/older-idle',
  ]);
});
