import { describe, expect, it } from 'vitest';

import {
  activePinnedSidebarEntryIds,
  buildPinnedSidebarRank,
  isPinnedEntryInMachineScope,
  isPinnedProjectEntryId,
  pinnedProjectEntryId,
  pinnedSidebarEntryComparisonKey,
  projectKeyFromPinnedEntryId,
  sortPinnedSidebarEntries,
  withPinnedFromOtherScopes,
  type PinnedSidebarEntry,
} from '@/features/cc-agent/lib/pinnedSidebarOrder';
import type { Session } from '@/lib/ccAgent.types';
import {
  mergeVisibleReorder,
  normalizeManualPinnedOrder,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';

describe('pinned sidebar mixed project/conversation order', () => {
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

  it('tells whether a pinned entry belongs to the selected machines', () => {
    const local: PinnedSidebarEntry = {
      kind: 'session',
      id: 'local-task',
      session: { id: 'local-task', deviceLinkDeviceId: null } as unknown as Session,
    };
    const remote: PinnedSidebarEntry = {
      kind: 'session',
      id: 'remote-task',
      session: { id: 'remote-task', deviceLinkDeviceId: 'device-a' } as unknown as Session,
    };
    const remoteProject = {
      kind: 'project',
      id: 'project:device:device-b:/repo',
      project: { deviceLinkDeviceId: 'device-b', sessions: [] },
      displaySessions: [],
    } as unknown as PinnedSidebarEntry;

    for (const entry of [local, remote, remoteProject]) {
      expect(isPinnedEntryInMachineScope(entry, 'all')).toBe(true);
    }
    expect(isPinnedEntryInMachineScope(local, ['local'])).toBe(true);
    expect(isPinnedEntryInMachineScope(remote, ['local'])).toBe(false);
    expect(isPinnedEntryInMachineScope(remoteProject, ['local'])).toBe(false);
    expect(isPinnedEntryInMachineScope(local, ['device-a'])).toBe(false);
    expect(isPinnedEntryInMachineScope(remote, ['device-a'])).toBe(true);
    expect(isPinnedEntryInMachineScope(remoteProject, ['local', 'device-b'])).toBe(true);
  });

  it('adds only out-of-scope pinned sessions, keyed by device and id', () => {
    type Row = Pick<Session, 'id' | 'pinnedAt' | 'deviceLinkDeviceId'>;
    const row = (id: string, pinned: boolean, deviceLinkDeviceId?: string): Row =>
      ({ id, pinnedAt: pinned ? '2026-12-07T00:00:00Z' : null, deviceLinkDeviceId }) as Row;
    const local = row('a', false);
    const remotePinned = row('b', true, 'device-a');
    const remotePlain = row('c', false, 'device-a');
    const sameIdRemotePinned = row('a', true, 'device-b');
    const scoped = [local];

    const merged = withPinnedFromOtherScopes(scoped, [local, remotePinned, remotePlain, sameIdRemotePinned]);
    expect(merged).toEqual([local, remotePinned, sameIdRemotePinned]);
    expect(withPinnedFromOtherScopes(scoped, scoped)).toBe(scoped);
    expect(withPinnedFromOtherScopes(scoped, [local, remotePlain])).toBe(scoped);
  });
});
