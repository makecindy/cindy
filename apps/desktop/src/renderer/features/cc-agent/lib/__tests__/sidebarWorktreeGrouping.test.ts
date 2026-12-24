// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import {
  buildMainListEntries,
  getMainListEntrySessions,
  type MainListEntry,
} from '../mainListModel';
import { groupSessions } from '../projectGrouping';
import {
  GROUP_BY_KEY,
  WORKTREE_GROUP_COLLAPSED_KEY,
  loadGroupBy,
  loadWorktreeGroupCollapsedKeys,
  persistGroupBy,
  persistWorktreeGroupCollapsedKeys,
} from '../../hooks/helpers/sidebarFilterCore';

function session(overrides: Partial<Session> & { id: string; updatedAt: string }): Session {
  return {
    userId: 'u',
    title: overrides.id,
    workingDir: null,
    workspaceKind: 'project',
    model: 'm',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: overrides.updatedAt,
    status: 'active',
    agentKind: 'cc',
    createdAt: overrides.updatedAt,
    _count: { messages: 1 },
    ...overrides,
  } as Session;
}

const REPO = '/repo';
const ALPHA = '/repo/.cindy-worktrees/alpha';
const BETA = '/repo/.cindy-worktrees/beta';

function fixtureSessions(): Session[] {
  return [
    session({
      id: 'alpha-1',
      title: 'Alpha 1',
      updatedAt: '2026-12-24T01:00:00Z',
      workingDir: ALPHA,
      projectDir: REPO,
      worktreePath: ALPHA,
    }),
    session({
      id: 'alpha-2',
      title: 'Alpha 2',
      updatedAt: '2026-12-24T05:00:00Z',
      workingDir: ALPHA,
      projectDir: REPO,
      worktreePath: ALPHA,
    }),
    session({
      id: 'beta-1',
      title: 'Beta 1',
      updatedAt: '2026-12-24T02:00:00Z',
      workingDir: BETA,
      projectDir: REPO,
      worktreePath: BETA,
    }),
    session({
      id: 'main-1',
      title: 'Main 1',
      updatedAt: '2026-12-24T04:00:00Z',
      workingDir: REPO,
      projectDir: REPO,
      worktreePath: null,
    }),
    session({
      id: 'unknown-1',
      title: 'Unknown 1',
      updatedAt: '2026-12-24T03:00:00Z',
      workingDir: REPO,
      projectDir: REPO,
      worktreePath: '   ',
    }),
  ];
}

function buildFixtureEntries(groupBy: 'project' | 'worktree' | 'flat', sessions = fixtureSessions()) {
  const grouped = groupSessions(sessions, { localPlatform: 'darwin' });
  expect(grouped.projects).toHaveLength(1);
  return buildMainListEntries({
    projects: grouped.projects,
    dialogues: [],
    unclassified: [],
    groupBy,
    groupDialogue: true,
    sortBy: 'recency',
    manualProjectOrder: [],
    projectKeyScope: 'darwin',
  });
}

function projectEntry(entries: MainListEntry[]) {
  const entry = entries.find((candidate) => candidate.kind === 'project');
  if (!entry || entry.kind !== 'project') throw new Error('missing project entry');
  return entry;
}

describe('sidebar worktree grouping', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('keeps project as the default and leaves project mode as a two-level project/task list', () => {
    expect(loadGroupBy()).toBe('project');
    const entries = buildFixtureEntries('project');
    expect(entries).toHaveLength(1);
    const entry = projectEntry(entries);
    expect(entry.worktreeGroups).toBeUndefined();
    expect(entry.project.projectKey).toBe('local:/repo');
    expect(getMainListEntrySessions(entry).map((value) => value.id)).toEqual([
      'alpha-2',
      'main-1',
      'unknown-1',
      'beta-1',
      'alpha-1',
    ]);
  });

  it('groups tasks by worktree identity inside a project and keeps direct and unrecognized tasks at project level', () => {
    const sessions = fixtureSessions();
    const entries = buildFixtureEntries('worktree', sessions);
    expect(entries).toHaveLength(1);
    const entry = projectEntry(entries);
    expect(entry.project.projectKey).toBe('local:/repo');
    expect(entry.worktreeGroups?.map((group) => group.name)).toEqual(['alpha', 'beta']);
    expect(entry.worktreeGroups?.map((group) => group.path)).toEqual([ALPHA, BETA]);
    expect(entry.worktreeGroups?.map((group) => group.sessions.map((value) => value.id))).toEqual([
      ['alpha-2', 'alpha-1'],
      ['beta-1'],
    ]);
    expect(entry.directSessions?.map((value) => value.id)).toEqual(['main-1', 'unknown-1']);

    const renderedTaskIds = [
      ...(entry.directSessions ?? []).map((value) => value.id),
      ...(entry.worktreeGroups ?? []).flatMap((group) => group.sessions.map((value) => value.id)),
    ];
    expect(renderedTaskIds).toHaveLength(entry.project.sessions.length);
    expect(new Set(renderedTaskIds)).toEqual(new Set(entry.project.sessions.map((value) => value.id)));
    expect(entry.project.sessions.every((value) => sessions.includes(value))).toBe(true);
    expect(sessions.map((value) => value.workingDir)).toEqual([
      ALPHA,
      ALPHA,
      BETA,
      REPO,
      REPO,
    ]);
  });

  it('recognizes a worktree with no stored worktreePath from its managed worktree directory', () => {
    const legacy = session({
      id: 'legacy-1',
      title: 'Legacy 1',
      updatedAt: '2026-12-24T06:00:00Z',
      workingDir: '/repo/.cindy-worktrees/gamma',
      projectDir: REPO,
      worktreePath: null,
    });
    const entries = buildFixtureEntries('worktree', [...fixtureSessions(), legacy]);
    const entry = projectEntry(entries);
    expect(entry.worktreeGroups?.map((group) => group.name)).toEqual(['gamma', 'alpha', 'beta']);
    expect(entry.worktreeGroups?.[0].sessions.map((value) => value.id)).toEqual(['legacy-1']);
    expect(entry.directSessions?.map((value) => value.id)).toEqual(['main-1', 'unknown-1']);
  });

  it('groups a task without worktreePath from a worktree subdirectory into its worktree group', () => {
    const sessions = fixtureSessions().map((value) =>
      value.id === 'alpha-1'
        ? { ...value, workingDir: `${ALPHA}/src`, worktreePath: null }
        : value,
    );
    const entries = buildFixtureEntries('worktree', sessions);
    const entry = projectEntry(entries);
    expect(entry.worktreeGroups?.map((group) => group.name)).toEqual(['alpha', 'beta']);
    expect(entry.worktreeGroups?.map((group) => group.path)).toEqual([ALPHA, BETA]);
    expect(entry.worktreeGroups?.map((group) => group.sessions.map((value) => value.id))).toEqual([
      ['alpha-2', 'alpha-1'],
      ['beta-1'],
    ]);
    expect(entry.directSessions?.map((value) => value.id)).toEqual(['main-1', 'unknown-1']);
  });

  it('orders groups and tasks with the existing sort modes', () => {
    const sessions = fixtureSessions().map((value) => {
      if (value.id === 'alpha-1') return { ...value, createdAt: '2026-12-24T04:30:00Z' };
      if (value.id === 'alpha-2') return { ...value, createdAt: '2026-12-24T00:30:00Z' };
      if (value.id === 'beta-1') return { ...value, createdAt: '2026-12-24T06:00:00Z' };
      return value;
    });
    const grouped = groupSessions(sessions, { localPlatform: 'darwin' });
    const byCreated = projectEntry(buildMainListEntries({
      projects: grouped.projects,
      dialogues: [],
      groupBy: 'worktree',
      groupDialogue: true,
      sortBy: 'created',
      manualProjectOrder: [],
    }));
    expect(byCreated.worktreeGroups?.map((group) => group.name)).toEqual(['beta', 'alpha']);
    expect(byCreated.worktreeGroups?.map((group) => group.sessions.map((value) => value.id))).toEqual([
      ['beta-1'],
      ['alpha-1', 'alpha-2'],
    ]);
    expect(byCreated.directSessions?.map((value) => value.id)).toEqual(['main-1', 'unknown-1']);

    const byPriority = projectEntry(buildMainListEntries({
      projects: grouped.projects,
      dialogues: [],
      groupBy: 'worktree',
      groupDialogue: true,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set(),
        attentionSessionIds: new Set(['beta-1']),
        waitingSessionIds: new Set(['beta-1']),
      },
    }));
    expect(byPriority.worktreeGroups?.map((group) => group.name)).toEqual(['beta', 'alpha']);
  });

  it('persists and restores the explicit worktree grouping preference', () => {
    persistGroupBy('worktree');
    expect(localStorage.getItem(GROUP_BY_KEY)).toBe('worktree');
    expect(loadGroupBy()).toBe('worktree');
    persistGroupBy('project');
    expect(loadGroupBy()).toBe('project');
    localStorage.setItem(GROUP_BY_KEY, 'not-a-mode');
    expect(loadGroupBy()).toBe('project');
  });

  it('persists collapsed worktree groups independently', () => {
    const entry = projectEntry(buildFixtureEntries('worktree'));
    const alphaKey = entry.worktreeGroups?.[0]?.key as string;
    const betaKey = entry.worktreeGroups?.[1]?.key as string;
    expect(alphaKey).not.toBe(betaKey);
    persistWorktreeGroupCollapsedKeys(new Set([alphaKey]));
    expect(localStorage.getItem(WORKTREE_GROUP_COLLAPSED_KEY)).toBe(JSON.stringify([alphaKey]));
    expect(loadWorktreeGroupCollapsedKeys()).toEqual(new Set([alphaKey]));
  });
});
