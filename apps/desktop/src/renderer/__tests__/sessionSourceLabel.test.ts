import { describe, expect, it } from 'vitest';

import { buildSessionSourceLabelMap } from '@/features/cc-agent/lib/sessionSourceLabel';
import { groupSessions, projectIdentityKeyForSession, type ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import type { Session } from '@/lib/ccAgent.types';

let seq = 0;
function s(partial: Partial<Session>): Session {
  seq += 1;
  const updatedAt = partial.updatedAt ?? '2026-01-01T00:00:00.000Z';
  return {
    id: partial.id ?? `s${seq}`,
    userId: 'u',
    title: partial.title ?? `t${seq}`,
    workingDir: partial.workingDir ?? null,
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
    pinnedAt: partial.pinnedAt ?? null,
    userSendAt: partial.userSendAt !== undefined ? partial.userSendAt : updatedAt,
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    remoteHostId: partial.remoteHostId ?? null,
    deviceLinkDeviceId: partial.deviceLinkDeviceId,
    deviceLinkDeviceName: partial.deviceLinkDeviceName,
    deviceLinkConnectionStatus: partial.deviceLinkConnectionStatus,
    extraDirs: partial.extraDirs ?? [],
    createdAt: partial.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt,
    _count: partial._count,
  };
}

function projectNodeFor(session: Session, displayName: string): ProjectNode {
  const projectKey = projectIdentityKeyForSession(session);
  if (!projectKey) throw new Error('test session has no project key');
  return {
    projectKey,
    scope: 'local',
    workingDir: session.workingDir ?? '',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName,
    segments: 1,
    sessions: [session],
    latestActivityAt: session.updatedAt,
  };
}

describe('buildSessionSourceLabelMap', () => {
  it('labels pinned Cindy Make tasks with their feature name rather than a worktree id', () => {
    const personal = {
      ...s({ id: 'personal', workingDir: '/managed/worktrees/run-id' }),
      source: 'cindy-make' as const,
    };
    const map = buildSessionSourceLabelMap([personal], [], 'Dialogue', 'Cindy Make');
    expect(map.get(personal.id)).toBe('Cindy Make');
  });


  it('does not label standalone dialogue sessions', () => {
    const d = s({ id: 'd1', workspaceKind: 'dialogue' });
    const map = buildSessionSourceLabelMap([d], []);
    expect(map.has('d1')).toBe(false);
  });

  it('uses the matching ProjectNode displayName for a project session', () => {
    const p = s({ id: 'p1', workspaceKind: 'project', workingDir: '/home/me/repo-a' });
    const node = projectNodeFor(p, 'parent/repo-a');
    const map = buildSessionSourceLabelMap([p], [node]);
    expect(map.get('p1')).toBe('parent/repo-a');
  });

  it('can keep source labels separate for rows with the same session id on different devices', () => {
    const local = s({ id: 'same-id', workingDir: '/repo/local' });
    const remote = s({ id: 'same-id', workingDir: '/repo/remote', deviceLinkDeviceId: 'other-device' });
    const map = buildSessionSourceLabelMap([local, remote], [], '', undefined, sessionRowKey);
    expect(map.get(sessionRowKey(local))).toBe('local');
    expect(map.get(sessionRowKey(remote))).toBe('remote');
  });

  it('uses the grouped project alias for every Windows path casing', () => {
    const first = s({ id: 'first', workingDir: 'C:/Repo/Foo' });
    const second = s({ id: 'second', workingDir: 'C:/repo/foo' });
    const sessions = [first, second];
    const { projects } = groupSessions(sessions, {
      localPlatform: 'win32',
      projectAliases: new Map([[projectIdentityKeyForSession(first)!, 'Shared Project']]),
    });
    expect(projects).toHaveLength(1);
    const map = buildSessionSourceLabelMap(sessions, projects, '', undefined, sessionRowKey);
    expect(sessions.map(row => map.get(sessionRowKey(row)))).toEqual(['Shared Project', 'Shared Project']);
  });

  it('falls back to POSIX workingDir basename when no ProjectNode matches', () => {
    const p = s({ id: 'p2', workspaceKind: 'project', workingDir: '/home/me/my-proj' });
    const map = buildSessionSourceLabelMap([p], []);
    expect(map.get('p2')).toBe('my-proj');
  });

  it('falls back to Windows workingDir basename (backslash separator)', () => {
    const p = s({ id: 'p3', workspaceKind: 'project', workingDir: 'D:\\code\\win-proj' });
    const map = buildSessionSourceLabelMap([p], []);
    expect(map.get('p3')).toBe('win-proj');
  });

  it('does not inject a label when a project session has no workingDir', () => {
    const p = s({ id: 'p4', workspaceKind: 'project', workingDir: null });
    const map = buildSessionSourceLabelMap([p], []);
    expect(map.has('p4')).toBe(false);
  });

  it('handles a mixed batch, only injecting resolvable project sources', () => {
    const d = s({ id: 'm-d', workspaceKind: 'dialogue' });
    const named = s({ id: 'm-named', workspaceKind: 'project', workingDir: '/x/named-proj' });
    const node = projectNodeFor(named, 'named-proj');
    const fallback = s({ id: 'm-fb', workspaceKind: 'project', workingDir: '/x/fallback-proj' });
    const empty = s({ id: 'm-empty', workspaceKind: 'project', workingDir: null });

    const map = buildSessionSourceLabelMap([d, named, fallback, empty], [node]);

    expect(map.has('m-d')).toBe(false);
    expect(map.get('m-named')).toBe('named-proj');
    expect(map.get('m-fb')).toBe('fallback-proj');
    expect(map.has('m-empty')).toBe(false);
    expect(map.size).toBe(2);
  });
});
