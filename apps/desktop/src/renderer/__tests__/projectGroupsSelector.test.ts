import { describe, expect, it } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { groupSessions, type GroupSessionsOptions } from '@/features/cc-agent/lib/projectGrouping';
import { createProjectGroupsSelector } from '@/features/cc-agent/lib/projectGroupsSelector';
import { sessionCardVisualCases } from '@/features/cc-agent/sidebar/__fixtures__/sessionCardVisualCases';

function fixtures(): Session[] {
  return Array.from({ length: 1000 }, (_, i) => ({
    ...sessionCardVisualCases[0].session,
    id: `task-${i}`,
    title: `Task ${i}`,
    workingDir: `/projects/project-${i % 25}`,
    pinnedAt: i % 29 === 0 ? '2026-09-01T00:00:00.000Z' : null,
    userSendAt: new Date(Date.UTC(2026, 8, 1, 0, i)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 8, 1, 0, i)).toISOString(),
  }));
}

describe('project grouping structural reuse', () => {
  it('regroups an unchanged row when provisional draft identity changes', () => {
    const select = createProjectGroupsSelector();
    const rows = [{ ...fixtures()[1], userSendAt: null, _count: { messages: 0 } }];
    expect(select(rows).unclassified).toEqual(rows);
    const placed = select(rows, { provisionalDraftTaskId: rows[0].id });
    expect(placed.unclassified).toEqual([]);
    expect(placed.projects[0]?.sessions).toEqual(rows);
    expect(select(rows, { provisionalDraftTaskId: null }).unclassified).toEqual(rows);
  });

  it('updates timestamp/preview/spend without rebuilding untouched groups or stale row data', () => {
    const select = createProjectGroupsSelector();
    const sessions = fixtures();
    const before = select(sessions, {});
    const next = sessions.slice();
    next[1] = {
      ...next[1],
      updatedAt: '2026-09-15T00:00:00.000Z',
      preview: 'new',
      totalCostUsd: 3,
    };
    const after = select(next, {});
    expect(after).toEqual(groupSessions(next));
    expect(after.pinned).toBe(before.pinned);
    expect(after.projects.filter((p, i) => p === before.projects[i])).toHaveLength(24);
    expect(after.projects.flatMap((p) => p.sessions).find((s) => s.id === next[1].id)).toBe(
      next[1],
    );
    expect(select(next.slice(), {})).toBe(after);
  });

  it.each<Partial<Session>>([
    { userSendAt: '2026-09-20T00:00:00.000Z' },
    { workingDir: '/different/project' },
    { workspaceKind: 'dialogue' },
    { status: 'archived' },
    { pinnedAt: '2026-09-20T00:00:00.000Z' },
    { deviceLinkDeviceId: 'remote', deviceLinkDeviceName: 'Machine' },
    { deviceLinkConnectionStatus: 'disconnected' },
    { title: 'renamed' },
    { createdAt: '2020-01-01T00:00:00.000Z' },
    { _count: { messages: 0 } },
  ])('matches canonical grouping after mutation %j', (patch) => {
    const select = createProjectGroupsSelector();
    const sessions = fixtures();
    select(sessions, {});
    const next = sessions.slice();
    next[1] = { ...next[1], ...patch };
    expect(select(next, {})).toEqual(groupSessions(next));
  });

  it('preserves updatedAt sorting fallback for unsent tasks and draft placement', () => {
    const select = createProjectGroupsSelector();
    const sessions = fixtures();
    sessions[1] = { ...sessions[1], userSendAt: null, _count: { messages: 0 } };
    select(sessions, {});
    const next = sessions.slice();
    next[1] = { ...next[1], updatedAt: '2026-09-20T00:00:00.000Z' };
    expect(select(next, {})).toEqual(groupSessions(next));
    const withMessage = next.map((s, i) => (i === 1 ? { ...s, _count: { messages: 1 } } : s));
    expect(select(withMessage, {})).toEqual(groupSessions(withMessage));
  });

  it('invalidates aliases, persistent projects, pin inclusion, insertion and removal', () => {
    const select = createProjectGroupsSelector();
    let sessions = fixtures();
    const options: GroupSessionsOptions[] = [
      {},
      { includePinnedInProjects: true },
      { projectAliases: new Map([['/projects/project-1', 'Alias']]) },
      {
        persistentLocalProjects: [
          { workingDir: '/empty', lastUsedAt: '2026-09-20', knownAgentKinds: ['cc'] },
        ],
      },
    ];
    for (const option of options) {
      expect(select(sessions, option)).toEqual(groupSessions(sessions, option));
      sessions = sessions.slice(1);
      expect(select(sessions, option)).toEqual(groupSessions(sessions, option));
    }
    sessions = [...fixtures().slice(0, 1), ...sessions];
    expect(select(sessions, {})).toEqual(groupSessions(sessions));
  });

  it('reuses equivalent persistent catalogues while retaining fresh pinned and dialogue rows', () => {
    const select = createProjectGroupsSelector();
    const sessions = fixtures();
    sessions[1] = { ...sessions[1], workspaceKind: 'dialogue' };
    const options: GroupSessionsOptions = {
      includePinnedInProjects: true,
      persistentLocalProjects: [
        { workingDir: '/empty', lastUsedAt: '2026-09-01', knownAgentKinds: ['cc'] },
      ],
    };
    const before = select(sessions, options);
    const next = sessions.map((s, i) =>
      i < 3 ? { ...s, title: 'fresh', updatedAt: '2026-09-20' } : s,
    );
    const after = select(next, {
      ...options,
      persistentLocalProjects: structuredClone(options.persistentLocalProjects),
    });
    expect(after).toEqual(groupSessions(next, options));
    expect(after.pinned[0]).toBe(next[0]);
    expect(after.dialogues[0]).toBe(next[1]);
    expect(after.projects.filter((p, i) => p === before.projects[i]).length).toBeGreaterThan(20);
  });
});

function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    workingDir: `/workspace/${id}`,
    workspaceKind: 'project',
    status: 'active',
    pinnedAt: null,
    userSendAt: '2026-08-01T00:00:00Z',
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-01T00:00:00Z',
    _count: { messages: 1 },
    ...patch,
  } as Session;
}

describe('project grouping projection', () => {
  it.each([
    { localPlatform: 'darwin', root: '/repo', selectedRoot: '/repo' },
    { localPlatform: 'win32', root: 'D:/Repo', selectedRoot: 'd:/repo' },
  ])('keeps sibling projects separate across worktree checkout on $localPlatform', ({ localPlatform, root, selectedRoot }) => {
    const select = createProjectGroupsSelector();
    const options = {
      localPlatform,
      persistentLocalProjects: [root, `${root}/app`, `${root}/docs`].map(workingDir => ({
        workingDir, lastUsedAt: '2026-08-01', knownAgentKinds: ['cc'],
      })),
    };
    const tasks = ['app', 'docs'].map(id => {
      const projectDir = `${selectedRoot}/${id}`;
      return session(id, { workingDir: projectDir, projectDir });
    });
    const checkedOut = tasks.map(task => ({
      ...task,
      workingDir: `${root}/.cindy-worktrees/${task.id}`,
    }));

    for (const rows of [tasks, checkedOut]) {
      const { projects } = select(rows, options);
      expect(projects).toHaveLength(3);
      expect(projects.find(p => p.workingDir === root)?.sessions).toEqual([]);
      for (const task of rows) {
        expect(projects.find(p => p.workingDir === `${root}/${task.id}`)?.sessions).toEqual([task]);
      }
    }
  });

  it('reuses untouched local and remote projects across device snapshots and reordered groups', () => {
    const select = createProjectGroupsSelector();
    const a = session('task', { deviceLinkDeviceId: 'A', workingDir: '/repo' });
    const b = session('task', { deviceLinkDeviceId: 'B', workingDir: '/repo' });
    const local = session('local');
    const directory = {
      workingDir: '/empty', deviceLinkDeviceId: 'B', deviceLinkDeviceName: 'Laptop',
      deviceLinkConnectionStatus: 'connected' as const, knownAgentKinds: ['cc'], lastUsedAt: '2026-08-01',
    };
    const options = { persistentRemoteProjects: [directory] };
    const before = select([a, b, local], options);
    const previous = new Map(before.projects.map(project => [project.projectKey, project]));
    const fresh = { ...a, userSendAt: '2026-09-01T00:00:00Z', title: 'latest' };
    const rows = [b, local, fresh];
    const next = select(rows, structuredClone(options));
    const grouped = groupSessions(rows, options);
    expect(next).toEqual(grouped);
    expect(Object.keys(next)).toEqual(Object.keys(grouped));
    expect(next.projects).toHaveLength(4);
    expect(next.projects[0].sessions[0]).toBe(fresh);
    expect(next.projects[0]).not.toBe(previous.get(next.projects[0].projectKey));
    for (const project of next.projects.slice(1)) {
      expect(project).toBe(previous.get(project.projectKey));
    }
    expect(select(rows, structuredClone(options))).toBe(next);
    const changed = { persistentRemoteProjects: [{ ...directory, knownAgentKinds: ['pi'] }] };
    const updated = select(rows, changed);
    expect(updated).toEqual(groupSessions(rows, changed));
    expect(updated.projects.find(p => p.workingDir === '/empty')?.persistentKnownAgentKinds).toEqual(['pi']);
  });

  it('keeps empty project metadata, device connectivity, and same-sized row replacements current', () => {
    const select = createProjectGroupsSelector();
    const row = session('one', { deviceLinkDeviceId: 'A', workingDir: '/repo' });
    const directory = {
      workingDir: '/empty', deviceLinkDeviceId: 'A', deviceLinkDeviceName: 'First',
      deviceLinkConnectionStatus: 'connected' as const, knownAgentKinds: ['cc'], lastUsedAt: '2026-08-01',
    };
    const initial = select([row], { persistentRemoteProjects: [directory] });
    const replacement = { ...row, id: 'two' };
    const options = { persistentRemoteProjects: [{
      ...directory, deviceLinkDeviceName: 'Second', deviceLinkConnectionStatus: 'disconnected' as const,
    }] };
    const next = select([replacement], options);
    expect(next).toEqual(groupSessions([replacement], options));
    expect(next.projects.find(p => p.workingDir === '/repo')?.sessions[0]).toBe(replacement);
    expect(next.projects.find(p => p.workingDir === '/empty')).not.toBe(
      initial.projects.find(p => p.workingDir === '/empty'),
    );
  });

  it('publishes row patches in every bucket without invalidating unrelated projects', () => {
    const rows = [session('a', { pinnedAt: '2026-08-01T00:00:00Z' }), session('b')];
    const options = { includePinnedInProjects: true };
    const select = createProjectGroupsSelector();
    const before = select(rows, options);
    const changed = {
      ...rows[0],
      title: 'new title',
      totalCostUsd: 12,
      updatedAt: '2026-08-02T00:00:00Z',
      _count: { messages: 20 },
    };
    const after = select([changed, rows[1]], options);
    expect(after).toEqual(groupSessions([changed, rows[1]], options));
    expect(after.pinned[0]).toBe(changed);
    expect(after.projects.find((p) => p.workingDir.endsWith('/a'))?.sessions[0]).toBe(changed);
    expect(after.projects.find((p) => p.workingDir.endsWith('/b'))).toBe(
      before.projects.find((p) => p.workingDir.endsWith('/b')),
    );
    expect(after.dialogues).toBe(before.dialogues);
    expect(select([changed, rows[1]], options)).toBe(after);
  });

  it.each([
    { workingDir: '/other/repo' },
    { pinnedAt: '2026-09-01T00:00:00Z' },
    { status: 'archived' },
    { workspaceKind: 'dialogue' },
    { userSendAt: '2026-09-01T00:00:00Z' },
    { createdAt: '2020-01-01T00:00:00Z' },
    { remoteHostId: 'ssh-host' },
    { deviceLinkDeviceId: 'device', deviceLinkDeviceName: 'Mac' },
    { deviceLinkConnectionStatus: 'disconnected' },
    { source: 'scheduler' },
    { orcaRole: 'lead' },
    { agentKind: 'pi' },
  ] as Partial<Session>[])(
    'matches canonical regrouping when structural fields change: %j',
    (patch) => {
      const rows = [session('a'), session('b', { workingDir: '/other/a' })];
      const select = createProjectGroupsSelector();
      select(rows);
      const changed = [{ ...rows[0], ...patch }, rows[1]];
      expect(select(changed)).toEqual(groupSessions(changed));
    },
  );

  it('invalidates first-message classification and the fallback draft clock', () => {
    const draft = session('draft', { userSendAt: null, _count: { messages: 0 } });
    const select = createProjectGroupsSelector();
    expect(select([draft]).unclassified).toHaveLength(1);
    const firstReply = { ...draft, _count: { messages: 1 } };
    expect(select([firstReply])).toEqual(groupSessions([firstReply]));
    expect(select([firstReply]).projects).toHaveLength(1);
    const later = { ...firstReply, updatedAt: '2026-09-01T00:00:00Z' };
    expect(select([later]).projects[0].latestActivityAt).toBe(later.updatedAt);
  });

  it('preserves stable-sort input order and resets on removal or empty data', () => {
    const rows = [session('a', { workingDir: '/same' }), session('b', { workingDir: '/same' })];
    const select = createProjectGroupsSelector();
    select(rows);
    for (const next of [[rows[1], rows[0]], [rows[1]], [], rows]) {
      expect(select(next)).toEqual(groupSessions(next));
    }
  });

  it('invalidates aliases, platform, pinned/draft policy and persistent projects', () => {
    const rows = [session('a')];
    const select = createProjectGroupsSelector();
    const policies: GroupSessionsOptions[] = [
      {},
      { projectAliases: new Map([['local:/workspace/a', 'Alias']]) },
      { localPlatform: 'win32' },
      { includePinnedInProjects: true },
      { includeDraftsInProjects: true },
      {
        persistentLocalProjects: [
          { workingDir: '/empty', lastUsedAt: '2026-09-01T00:00:00Z', knownAgentKinds: ['pi'] },
        ],
      },
    ];
    for (const options of policies)
      expect(select(rows, options)).toEqual(groupSessions(rows, options));
  });

  it('refreshes a remote project name without requiring its session rows to change', () => {
    const rows = [session('a', { deviceLinkDeviceId: 'device', workingDir: '/repo' })];
    const select = createProjectGroupsSelector();
    expect(select(rows).projects[0].displayName).toBe('repo');
    const withName = (alias: string): GroupSessionsOptions => ({
      remoteProjectAliases: new Map([['device', {
        aliases: [{ projectKey: 'local:/repo', alias }], platform: 'darwin',
      }]]),
    });
    expect(select(rows, withName('Renamed')).projects[0].displayName).toBe('Renamed');
    expect(select(rows, withName('Changed again')).projects[0].displayName).toBe('Changed again');
    expect(select(rows, { remoteProjectAliases: new Map() }).projects[0].displayName).toBe('repo');
  });

  it('invalidates names when only complete project membership changes', () => {
    const local = session('local', { deviceLinkDeviceId: 'device', workingDir: '/repo' });
    const ssh = session('ssh', { ...local, id: 'ssh', remoteHostId: 'ssh-a' });
    const rows = [local];
    const remoteProjectAliases = new Map([['device', { platform: 'darwin', aliases: [{ projectKey: 'local:/repo', alias: 'Local alias' }] }]]);
    const select = createProjectGroupsSelector();
    expect(select(rows, { remoteProjectAliases, projectAliasMembers: rows }).projects[0].displayName).toBe('Local alias');
    const members = [local, ssh];
    expect(select(rows, { remoteProjectAliases, projectAliasMembers: members }).projects[0].displayName).toBe('repo');
    expect(select(rows, { remoteProjectAliases, projectAliasMembers: rows }).projects[0].displayName).toBe('Local alias');
  });

  it.each<Partial<Session>>([
    { remoteHostId: null },
    { workingDir: '/elsewhere' },
    { deviceLinkDeviceId: 'another-device' },
    { workspaceKind: 'dialogue' },
    { status: 'deleted' },
    { orcaRole: 'worker' },
  ])('refreshes alias eligibility for an out-of-filter member change %j', (patch) => {
    const local = session('same-id', { deviceLinkDeviceId: 'device', workingDir: '/repo' });
    const ssh = session('ssh', { deviceLinkDeviceId: 'device', workingDir: '/repo', remoteHostId: 'ssh-a' });
    const rows = [local];
    const remoteProjectAliases = new Map([['device', { platform: 'darwin', aliases: [{ projectKey: 'local:/repo', alias: 'Host alias' }] }]]);
    const select = createProjectGroupsSelector();
    expect(select(rows, { remoteProjectAliases, projectAliasMembers: [local, ssh] }).projects[0].displayName).toBe('repo');
    const options = { remoteProjectAliases, projectAliasMembers: [local, { ...ssh, ...patch }] };
    const result = select(rows, options);
    expect(result).toEqual(groupSessions(rows, options));
    expect(result.projects[0].displayName).toBe('Host alias');
  });

  it('reuses equal persistent catalogues but refreshes changed project metadata', () => {
    const rows = [session('a')];
    const projects = [
      { workingDir: '/empty', lastUsedAt: '2026-09-01T00:00:00Z', knownAgentKinds: ['pi'] },
    ];
    const select = createProjectGroupsSelector();
    const first = select(rows, { persistentLocalProjects: projects });
    expect(
      select(rows, {
        persistentLocalProjects: projects.map((p) => ({
          ...p,
          knownAgentKinds: [...p.knownAgentKinds],
        })),
      }),
    ).toBe(first);
    const changed = { persistentLocalProjects: [{ ...projects[0], knownAgentKinds: ['cc'] }] };
    expect(select(rows, changed)).toEqual(groupSessions(rows, changed));
  });

  it('recomputes when includeEmptyLocalProjects changes', () => {
    const rows = [session('a', { workingDir: '/active', userSendAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' })];
    const persistent = [{ workingDir: '/empty', lastUsedAt: '2026-09-01T00:00:00Z', knownAgentKinds: ['cc'] }];
    const select = createProjectGroupsSelector();
    const shown = select(rows, { persistentLocalProjects: persistent, includeEmptyLocalProjects: true });
    expect(shown.projects.map((p) => p.workingDir)).toEqual(['/active', '/empty']);
    const hidden = select(rows, { persistentLocalProjects: persistent, includeEmptyLocalProjects: false });
    expect(hidden.projects.map((p) => p.workingDir)).toEqual(['/active']);
  });
});
