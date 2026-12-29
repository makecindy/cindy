import { describe, expect, it } from 'vitest';

import {
  activePinnedSidebarEntryIds,
  buildPinnedSidebarRank,
  isPinnedProjectEntryId,
  pinnedProjectEntryId,
  pinnedProjectDisplaySessions,
  pinnedProjectRow,
  pinnedSidebarEntryComparisonKey,
  projectKeyFromPinnedEntryId,
  sortPinnedSidebarEntries,
  type PinnedSidebarEntry,
} from '@/features/cc-agent/lib/pinnedSidebarOrder';
import { groupSessions } from '@/features/cc-agent/lib/projectGrouping';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import type { Session } from '@/lib/ccAgent.types';
import {
  mergeVisibleReorder,
  normalizeManualPinnedOrder,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';

describe('pinned sidebar mixed project/conversation order', () => {
  it('restores a hidden pinned project as soon as a child can be displayed', () => {
    const task = {
      id: 'new', workingDir: '/repo', workspaceKind: 'project', status: 'active',
      updatedAt: '2026-12-09T00:00:00Z', _count: { messages: 1 },
    } as Session;
    const pin = { ...task, id: 'own-pin', pinnedAt: task.updatedAt };
    const archived = { ...task, id: 'old', status: 'archived' as const };
    const groups = groupSessions([pin], { includePinnedInProjects: true });
    const project = groups.projects[0];
    const empty = { ...project, sessions: [] };
    for (const mode of ['tasks', 'inbox'] as const) {
      expect(pinnedProjectRow(empty, mode, false)).toEqual({ project: empty, displaySessions: [] });
      expect(pinnedProjectRow(empty, mode, true)).toBeNull();
      expect(pinnedProjectRow(project, mode, true)).toBeNull();
      const restored = { ...project, sessions: [pin, task] };
      expect(pinnedProjectRow(restored, mode, true)).toEqual({ project: restored, displaySessions: [task] });
    }
    const history = { ...project, sessions: [archived] };
    expect(pinnedProjectRow(history, 'inbox', true)).toBeNull();
    expect(pinnedProjectRow(history, 'tasks', true)?.displaySessions).toEqual([archived]);
    expect(groups.pinned).toEqual([pin]);
  });

  it('shows only active non-Worker project children in inbox mode without losing archived history or explicit pins', () => {
    const task = (id: string, patch: Partial<Session> = {}): Session => ({
      id,
      workspaceKind: 'project',
      workingDir: '/repo',
      status: 'active',
      updatedAt: '2026-12-09T00:00:00Z',
      _count: { messages: 1 },
      ...patch,
    }) as Session;
    const sessions = [
      task('ordinary'),
      task('lead', { orcaRole: 'lead' }),
      task('archived', { status: 'archived' }),
      task('archived-worker', { status: 'archived', orcaRole: 'worker' }),
      task('live-worker', { orcaRole: 'worker' }),
      task('explicit-pin', { pinnedAt: '2026-12-09T00:00:00Z' }),
      task('archived-pin', { status: 'archived', pinnedAt: '2026-12-09T00:00:00Z' }),
    ];
    const groups = groupSessions(sessions.filter(isTaskListSession), { includePinnedInProjects: true });
    const project = groups.projects[0];
    const ids = (rows: readonly Session[]) => rows.map(({ id }) => id).sort();

    expect(ids(pinnedProjectDisplaySessions(project.sessions, 'inbox'))).toEqual(['lead', 'ordinary']);
    expect(ids(pinnedProjectDisplaySessions(project.sessions, 'tasks'))).toEqual(['archived', 'lead', 'ordinary']);
    expect(ids(groups.pinned)).toEqual(['archived-pin', 'explicit-pin']);
    expect(ids(project.sessions)).toEqual(['archived', 'archived-pin', 'explicit-pin', 'lead', 'ordinary']);
  });

  it('never creates project nodes from archived Orca Workers even when passed directly to groupSessions', () => {
    const archivedEvalWorker = {
      id: 'eval-worker',
      workspaceKind: 'project',
      workingDir: '/tmp/eval-runs/59514941-05d1-41bc-aba4-421148d5525f/workspace',
      status: 'archived',
      orcaRole: 'worker',
      updatedAt: '2026-12-09T00:00:00Z',
      _count: { messages: 1 },
    } as Session;
    const pinnedWorker = { ...archivedEvalWorker, id: 'pinned-worker', pinnedAt: '2026-12-09T00:00:00Z' } as Session;
    const groups = groupSessions([archivedEvalWorker, pinnedWorker], { includePinnedInProjects: true });
    expect(groups.projects).toEqual([]);
    expect(groups.pinned).toEqual([]);
    expect(groups.dialogues).toEqual([]);
    expect(groups.unclassified).toEqual([]);
  });

  it('excludes a live Worker from pinned project children even if supplied directly', () => {
    const worker = { id: 'worker', status: 'active', orcaRole: 'worker' } as Session;
    expect(pinnedProjectDisplaySessions([worker], 'inbox')).toEqual([]);
  });

  it('sorts mixed pins by task activity and restores the untouched manual order', () => {
    const task = (id: string, lastActivityAt: string, updatedAt = lastActivityAt) =>
      ({ id, lastActivityAt, updatedAt }) as Session;
    const old = task('old', '2026-11-01T00:00:00Z', '2026-11-16T00:00:00Z');
    const newer = task('new', '2026-11-03T00:00:00Z');
    const newest = task('project-newest', '2026-11-04T00:00:00Z');
    const entries: PinnedSidebarEntry[] = [
      { kind: 'session', id: old.id, session: old },
      {
        kind: 'project',
        id: 'project:a',
        project: { sessions: [old, newest] },
        displaySessions: [old],
      } as PinnedSidebarEntry,
      { kind: 'session', id: newer.id, session: newer },
    ];
    expect(sortPinnedSidebarEntries(entries, 'recency').map((entry) => entry.id)).toEqual([
      'project:a',
      'new',
      'old',
    ]);
    expect(sortPinnedSidebarEntries(entries, 'manual').map((entry) => entry.id)).toEqual([
      'old',
      'project:a',
      'new',
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(['old', 'project:a', 'new']);
  });

  it('keeps manual tie order and places pins without valid activity last', () => {
    const task = (id: string, updatedAt: string) => ({ id, updatedAt }) as Session;
    const entries: PinnedSidebarEntry[] = [
      {
        kind: 'project',
        id: 'empty',
        project: { sessions: [] },
        displaySessions: [],
      } as unknown as PinnedSidebarEntry,
      { kind: 'session', id: 'first', session: task('first', '2026-11-01T00:00:00Z') },
      { kind: 'session', id: 'invalid', session: task('invalid', 'invalid-date') },
      { kind: 'session', id: 'second', session: task('second', '2026-11-01T00:00:00Z') },
    ];
    expect(sortPinnedSidebarEntries(entries, 'recency').map((entry) => entry.id)).toEqual([
      'first',
      'second',
      'empty',
      'invalid',
    ]);
  });

  it('encodes the stable project identity without depending on its display name', () => {
    const projectKey = 'remote:host-a:/workspace/my-project';
    const entryId = pinnedProjectEntryId(projectKey);

    expect(entryId).toBe('project:remote:host-a:/workspace/my-project');
    expect(isPinnedProjectEntryId(entryId)).toBe(true);
    expect(projectKeyFromPinnedEntryId(entryId)).toBe(projectKey);
    expect(projectKeyFromPinnedEntryId('conversation-id')).toBeNull();
  });

  it('keeps project pins while garbage-collecting stale conversation pins', () => {
    const project = pinnedProjectEntryId('local:/workspace/project-a');
    const active = activePinnedSidebarEntryIds(
      ['stale-conversation', project, 'active-conversation'],
      ['active-conversation'],
    );

    expect(
      normalizeManualPinnedOrder(['stale-conversation', project, 'active-conversation'], active),
    ).toEqual([project, 'active-conversation']);
  });

  it('deduplicates Windows project pins by comparison identity while preserving stored spelling', () => {
    const stored = pinnedProjectEntryId('local:D:/École/Project-A');
    const live = pinnedProjectEntryId('local:d:/école/project-a');

    expect(activePinnedSidebarEntryIds([stored, live], [], 'win32')).toEqual([stored]);
  });

  it('keeps the first persisted rank for duplicate Windows project identities', () => {
    const stored = pinnedProjectEntryId('local:D:/École/Project-A');
    const duplicate = pinnedProjectEntryId('local:d:/école/project-a');
    const identity = pinnedSidebarEntryComparisonKey(stored, 'win32');

    expect(Array.from(buildPinnedSidebarRank([stored, 'session-a', duplicate], 'win32'))).toEqual([
      [identity, 0],
      ['session-a', 1],
    ]);
  });

  it('reorders visible projects and conversations together while hidden entries keep their slots', () => {
    const projectA = pinnedProjectEntryId('local:/workspace/a');
    const projectB = pinnedProjectEntryId('local:/workspace/b');
    const full = [projectA, 'hidden-conversation', 'visible-conversation', projectB];

    expect(mergeVisibleReorder(full, [projectB, 'visible-conversation', projectA])).toEqual([
      projectB,
      'hidden-conversation',
      'visible-conversation',
      projectA,
    ]);
  });
});
