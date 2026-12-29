import { describe, expect, it } from 'vitest';

import {
  attachArchivedWorkerSearchSessionIds,
  buildPersistentLocalProjects,
  deviceLinkProjectKey,
  extractDisplayName,
  filterPersistentLocalProjectsByLastActivity,
  filterSidebarProjectNodes,
  groupSessions,
  normalizeProjectKey,
  normalizeWorkingDir,
  projectIdentityKey,
  projectSearchSessionIds,
  pinnedSessionIdsInDisplayOrder,
  persistentProjectMatchesVendor,
} from '@/features/cc-agent/lib/projectGrouping';
import {
  gcProjectsAgainstActive,
  normalizeManualPinnedOrder,
  normalizeManualProjectOrder,
  projectFilterIncludes,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
import {
  pinnedProjectEntryId,
  pinnedSidebarEntryComparisonKey,
} from '@/features/cc-agent/lib/pinnedSidebarOrder';
import type { Session } from '@/lib/ccAgent.types';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import { findProjectRepresentativeKey, visibleSidebarProjects } from '@/features/cc-agent/lib/sidebarProjectVisibility';

let id = 0;
function s(partial: Partial<Session>): Session {
  id += 1;
  const updatedAt = partial.updatedAt ?? '2026-01-01T00:00:00.000Z';
  const userSendAt = partial.userSendAt !== undefined ? partial.userSendAt : updatedAt;
  return {
    id: partial.id ?? `s${id}`,
    userId: 'u',
    title: partial.title ?? `t${id}`,
    workingDir: partial.workingDir ?? null,
    projectDir: partial.projectDir,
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
    userSendAt,
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    orcaRole: partial.orcaRole,
    source: partial.source,
    remoteHostId: partial.remoteHostId ?? null,
    deviceLinkDeviceId: partial.deviceLinkDeviceId,
    deviceLinkDeviceName: partial.deviceLinkDeviceName,
    deviceLinkConnectionStatus: partial.deviceLinkConnectionStatus,
    createdBySession: partial.createdBySession,
    orcaRemoteLead: partial.orcaRemoteLead,
    extraDirs: partial.extraDirs ?? [],
    createdAt: partial.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt,
    _count: partial._count,
  };
}

it('computes each project activity once per grouping, preserving status order and refreshing in-place changes', () => {
  let reads = 0;
  const rows = [2, 3, 1, 4].map((day) => {
    const row = s({ id: String(day), workingDir: '/repo', status: day === 4 ? 'archived' : 'active' });
    let time = new Date(Date.UTC(2026, 0, day)).toISOString();
    Object.defineProperty(row, 'lastActivityAt', {
      get: () => { reads++; return time; },
      set: (next: string) => { time = next; },
    });
    return row;
  });
  const first = groupSessions(rows).projects[0];
  expect(first.sessions.map((row) => row.id)).toEqual(['3', '2', '1', '4']);
  expect(first.latestActivityAt).toBe('2026-01-04T00:00:00.000Z');
  expect(reads).toBeLessThanOrEqual(rows.length);
  rows[0].lastActivityAt = '2030-01-01T00:00:00Z';
  const next = groupSessions(rows).projects[0];
  expect(next.sessions[0]).toBe(rows[0]);
  expect(next.latestActivityAt).toBe('2030-01-01T00:00:00Z');
});

describe('host project alias display', () => {
  it.each([undefined, 'remote-device'])('keeps execution directories under the selected project (%s)', deviceLinkDeviceId => {
    const sessions = [
      s({ id: 'one', projectDir: '/product', workingDir: '/tmp/checkout-one', deviceLinkDeviceId }),
      s({ id: 'two', projectDir: '/product', workingDir: '/repo/.cindy-worktrees/two', deviceLinkDeviceId }),
      s({ id: 'legacy', workingDir: '/product', deviceLinkDeviceId }),
    ];
    const key = deviceLinkDeviceId ? `device:${deviceLinkDeviceId}:/product` : 'local:/product';
    const groups = groupSessions(sessions, { projectAliases: new Map([[key, 'Product']]) });
    expect(groups.projects).toHaveLength(1);
    expect(groups.projects[0]).toMatchObject({ workingDir: '/product', displayName: 'Product' });
    expect(groups.projects[0].sessions.map(item => item.id).sort()).toEqual(['legacy', 'one', 'two']);
    expect(sessions[0].workingDir).toBe('/tmp/checkout-one');
  });
  it('mirrors each host independently and keeps controller-local overrides first', () => {
    const sessions = [
      s({ workingDir: '/repo', deviceLinkDeviceId: 'a' }),
      s({ workingDir: '/repo', deviceLinkDeviceId: 'b' }),
    ];
    const remoteProjectAliases = new Map([
      ['a', { platform: 'darwin', aliases: [{ projectKey: 'local:/repo', alias: 'Host A' }] }],
      ['b', { platform: 'darwin', aliases: [{ projectKey: 'local:/repo', alias: 'Host B' }] }],
    ]);
    const groups = groupSessions(sessions, {
      remoteProjectAliases,
      projectAliases: new Map([['device:a:/repo', 'My override']]),
    });
    expect(groups.projects.find((project) => project.deviceLinkDeviceId === 'a')?.displayName).toBe('My override');
    expect(groups.projects.find((project) => project.deviceLinkDeviceId === 'b')?.displayName).toBe('Host B');
    remoteProjectAliases.set('b', { platform: 'darwin', aliases: [] });
    expect(groupSessions(sessions, { remoteProjectAliases }).projects.find((project) => project.deviceLinkDeviceId === 'b')?.displayName).not.toBe('Host B');
  });

  it('matches Windows host aliases without changing the controller project key spelling', () => {
    const groups = groupSessions([s({ workingDir: 'C:/Repo/.worktrees/branch', deviceLinkDeviceId: 'a' })], {
      remoteProjectAliases: new Map([['a', {
        platform: 'win32', aliases: [{ projectKey: 'local:c:/repo', alias: 'Windows project' }],
      }]]),
    });
    expect(groups.projects[0]).toMatchObject({ projectKey: 'device:a:C:/Repo', displayName: 'Windows project' });
  });

  it.each(['local', 'ssh'])('keeps a mixed host directory name when %s is pinned', (kind) => {
    const local = s({ workingDir: '/repo', deviceLinkDeviceId: 'a', pinnedAt: kind === 'local' ? '2026-10-01' : null });
    const ssh = s({ workingDir: '/repo', deviceLinkDeviceId: 'a', remoteHostId: 'ssh-a', pinnedAt: kind === 'ssh' ? '2026-10-01' : null });
    const remoteProjectAliases = new Map([['a', { platform: 'darwin', aliases: [
      { projectKey: 'local:/repo', alias: 'Local alias' },
      { projectKey: 'remote:ssh-a:/repo', alias: 'SSH alias' },
    ] }]]);
    const result = groupSessions([local, ssh], { remoteProjectAliases });
    expect(result.projects[0].displayName).toBe('repo');
    expect(result.projects[0].sessions).toHaveLength(1);
    expect(result.pinned).toHaveLength(1);
  });

  it.each(['local', 'ssh'])('uses full members when status/activity filters leave only %s', (kind) => {
    const local = s({ workingDir: '/repo', deviceLinkDeviceId: 'a' });
    const ssh = s({ workingDir: '/repo/.worktrees/branch', deviceLinkDeviceId: 'a', remoteHostId: 'ssh-a' });
    const options = { projectAliasMembers: [local, ssh], remoteProjectAliases: new Map([['a', { platform: 'darwin', aliases: [
      { projectKey: 'local:/repo', alias: 'Local alias' },
      { projectKey: 'remote:ssh-a:/repo', alias: 'SSH alias' },
    ] }]]) };
    const visible = [kind === 'local' ? local : ssh];
    const result = groupSessions(visible, options);
    expect(result.projects[0].displayName).toBe('repo');
    expect(result.projects[0].sessions).toEqual(visible);
    const deleted: Session = { ...ssh, status: 'deleted' };
    expect(groupSessions([local], { ...options, projectAliasMembers: [local, deleted] }).projects[0].displayName).toBe('Local alias');
    expect(groupSessions([local], { ...options, projectAliases: new Map([['device:a:/repo', 'Override']]) }).projects[0].displayName).toBe('Override');
  });

  it('resolves unique SSH identities and does not borrow a name for a mixed local/SSH group', () => {
    const ssh = s({ workingDir: '/repo', deviceLinkDeviceId: 'a', remoteHostId: 'ssh-a' });
    const local = s({ workingDir: '/repo', deviceLinkDeviceId: 'a' });
    const remoteProjectAliases = new Map([['a', {
      platform: 'darwin', aliases: [
        { projectKey: 'local:/repo', alias: 'Local host project' },
        { projectKey: 'remote:ssh-a:/repo', alias: 'SSH project' },
      ],
    }]]);
    expect(groupSessions([ssh], { remoteProjectAliases }).projects[0].displayName).toBe('SSH project');
    expect(groupSessions([local, ssh], { remoteProjectAliases }).projects[0].displayName).toBe('repo');
  });
});

describe('normalizeWorkingDir', () => {
  it('returns null for nullish / empty / whitespace', () => {
    expect(normalizeWorkingDir(null)).toBeNull();
    expect(normalizeWorkingDir(undefined)).toBeNull();
    expect(normalizeWorkingDir('')).toBeNull();
    expect(normalizeWorkingDir('   ')).toBeNull();
  });

  it('converts Windows backslash to POSIX', () => {
    expect(normalizeWorkingDir('D:\\AIWork\\xdt-maker')).toBe('D:/AIWork/xdt-maker');
    expect(normalizeWorkingDir('C:\\foo\\bar\\')).toBe('C:/foo/bar');
  });

  it('strips trailing slash but keeps single root', () => {
    expect(normalizeWorkingDir('/foo/bar/')).toBe('/foo/bar');
    expect(normalizeWorkingDir('/foo/bar///')).toBe('/foo/bar');
    expect(normalizeWorkingDir('/')).toBe('/');
    expect(normalizeWorkingDir('D:/')).toBe('D:/');
    expect(normalizeWorkingDir('D:\\')).toBe('D:/');
  });

  it('leaves already-clean POSIX path unchanged', () => {
    expect(normalizeWorkingDir('/Users/sam/work/xdt-maker')).toBe('/Users/sam/work/xdt-maker');
  });

  it('normalizes project worktree paths to the base repo for sidebar grouping', () => {
    expect(normalizeWorkingDir('D:\\AI\\tl_web_agent\\.worktrees\\cx-20260526-104440')).toBe(
      'D:/AI/tl_web_agent',
    );
    expect(normalizeWorkingDir('\\\\?\\D:\\AI\\tl_web_agent\\.worktrees\\cx-20260526-104440')).toBe(
      'D:/AI/tl_web_agent',
    );
    expect(normalizeWorkingDir('/repo/.cindy-worktrees/auto-kypf0e/server')).toBe('/repo');
    expect(normalizeWorkingDir('/repo/.xdt-worktrees/auto-kypf0e/server')).toBe('/repo');
    expect(normalizeWorkingDir('/repo/.claude/worktrees/agent-a123/server')).toBe('/repo');
  });
});

describe('normalizeProjectKey', () => {
  it('maps legacy bare workingDir keys to local keys', () => {
    expect(normalizeProjectKey('/Users/sam/xdt-maker')).toBe('local:/Users/sam/xdt-maker');
  });

  it('keeps local-prefixed keys canonical', () => {
    expect(normalizeProjectKey('local:/Users/sam/xdt-maker/')).toBe('local:/Users/sam/xdt-maker');
  });

  it('keeps remote keys canonical', () => {
    expect(normalizeProjectKey('remote:host-a:/repo/')).toBe('remote:host-a:/repo');
  });
});

describe('extractDisplayName', () => {
  it('returns 1-segment basename when no collision', () => {
    const r = extractDisplayName('/Users/sam/xdt-maker', ['/Users/sam/claude-mem']);
    expect(r).toEqual({ name: 'xdt-maker', segments: 1 });
  });

  it('uses 2 segments to disambiguate same basename', () => {
    const all = ['/Users/sam/xdt-maker', '/workspace/xdt-maker'];
    expect(extractDisplayName('/Users/sam/xdt-maker', all)).toEqual({
      name: 'sam/xdt-maker',
      segments: 2,
    });
    expect(extractDisplayName('/workspace/xdt-maker', all)).toEqual({
      name: 'workspace/xdt-maker',
      segments: 2,
    });
  });

  it('falls back to 3 segments when 2 still collide', () => {
    const all = ['/a/b/foo', '/c/b/foo'];
    const r = extractDisplayName('/a/b/foo', all);
    expect(r.segments).toBe(3);
    expect(r.name).toBe('a/b/foo');
  });

  it('accepts exact duplicate residual collision as basename', () => {
    const all = ['/x/a/b/foo', '/x/a/b/foo'];
    const r = extractDisplayName('/x/a/b/foo', all);
    expect(r.segments).toBe(1);
    expect(r.name).toBe('foo');
  });

  it('expands beyond 3 segments when deeper same-tail paths still collide', () => {
    const all = [
      'D:/tl_linhengze_main/frontend/trunk/Editor/UE_game/Script/Lua',
      'D:/tl_linhengze_test/frontend/trunk/Editor/UE_game/Script/Lua',
    ];
    const r = extractDisplayName(all[0], all);
    expect(r.name).toBe('tl_linhengze_main/frontend/trunk/Editor/UE_game/Script/Lua');
    expect(r.segments).toBe(7);
  });

  it('honors project aliases before automatic display-name disambiguation', () => {
    const a = s({ workingDir: '/workspace/main/frontend/trunk/Editor/UE_game/Script/Lua' });
    const b = s({ workingDir: '/workspace/test/frontend/trunk/Editor/UE_game/Script/Lua' });
    const r = groupSessions([a, b], {
      projectAliases: new Map([
        ['local:/workspace/main/frontend/trunk/Editor/UE_game/Script/Lua', '主线 Lua'],
      ]),
    });
    const aliased = r.projects.find(
      (p) => p.workingDir === '/workspace/main/frontend/trunk/Editor/UE_game/Script/Lua',
    );
    const automatic = r.projects.find(
      (p) => p.workingDir === '/workspace/test/frontend/trunk/Editor/UE_game/Script/Lua',
    );
    expect(aliased?.displayName).toBe('主线 Lua');
    expect(aliased?.segments).toBe(0);
    expect(automatic?.displayName).toBe('test/frontend/trunk/Editor/UE_game/Script/Lua');
  });

  it('handles single-segment workingDir', () => {
    const r = extractDisplayName('/projects', ['/Users/me/projects']);
    expect(r.segments).toBe(2);
    expect(r.name).toBe('projects');
  });

  it('honors minSegments=2 to skip 1-segment shortcut', () => {
    const r = extractDisplayName('/Users/sam/xdt-maker', ['/workspace/xdt-maker'], 2);
    expect(r).toEqual({ name: 'sam/xdt-maker', segments: 2 });
  });
});

describe('groupSessions', () => {
  it('keeps a registered cloud project visible before the first task and merges that task by device', () => {
    const cloudProject = {
      workingDir: '/projects/test',
      lastUsedAt: '2026-08-12T08:00:00.000Z',
      knownAgentKinds: [],
      deviceLinkDeviceId: 'cloud-a',
      deviceLinkDeviceName: 'Cloud A',
      deviceLinkConnectionStatus: 'connected' as const,
    };
    const options = {
      persistentRemoteProjects: [cloudProject, { ...cloudProject, deviceLinkDeviceId: 'cloud-b' }],
      remoteProjectAliases: new Map([
        ['cloud-a', { platform: 'linux', aliases: [{ projectKey: 'local:/projects/test', alias: 'Test project' }] }],
      ]),
    };
    const empty = groupSessions([], options).projects;
    expect(empty).toHaveLength(2);
    expect(empty.find(project => project.deviceLinkDeviceId === 'cloud-a')).toMatchObject({
      projectKey: 'device:cloud-a:/projects/test',
      scope: 'remote',
      displayName: 'Test project',
      sessions: [],
      isPersistentRemote: true,
    });

    const first = s({ workingDir: '/projects/test', deviceLinkDeviceId: 'cloud-a' });
    const populated = groupSessions([first], options).projects;
    expect(populated).toHaveLength(2);
    expect(populated.find(project => project.deviceLinkDeviceId === 'cloud-a')?.sessions).toEqual([first]);
    expect(populated.find(project => project.deviceLinkDeviceId === 'cloud-b')?.sessions).toEqual([]);
  });

  it.each([true, false])('keeps a registered Windows project key with another task spelling (host platform received: %s)', (hasHostPlatform) => {
    const workingDir = 'C:/Work/Test';
    const options = {
      persistentRemoteProjects: [{
        workingDir, lastUsedAt: '2026-08-12T08:00:00.000Z', knownAgentKinds: [],
        deviceLinkDeviceId: 'windows', deviceLinkDeviceName: 'Windows',
        deviceLinkConnectionStatus: 'connected' as const,
      }],
      remoteProjectAliases: hasHostPlatform ? new Map([['windows', { platform: 'win32', aliases: [] }]]) : undefined,
    };
    const [empty] = groupSessions([], options).projects;
    const tasks = [
      s({ id: 'first', workingDir: 'c:/work/test', deviceLinkDeviceId: 'windows' }),
      s({ id: 'second', workingDir: 'C:/WORK/Test', deviceLinkDeviceId: 'windows' }),
    ];
    const populated = groupSessions(tasks, options).projects;
    expect(populated).toHaveLength(1);
    expect(populated[0]).toMatchObject({ projectKey: empty.projectKey, workingDir, isPersistentRemote: true });
    expect(populated[0].sessions).toEqual(expect.arrayContaining(tasks));

    const filteredOptions = {
      ...options,
      persistentRemoteProjects: [...options.persistentRemoteProjects, {
        ...options.persistentRemoteProjects[0], workingDir: 'C:/Work/Other',
      }],
      includeEmptyRemoteProjects: false,
    };
    const filtered = groupSessions([tasks[0]], filteredOptions).projects;
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ projectKey: empty.projectKey, workingDir, sessions: [tasks[0]] });
    expect(groupSessions([], filteredOptions).projects).toEqual([]);
  });

  it('uses synced remote tasks for vendor filtering when the catalog has no agent metadata', () => {
    const workingDir = '/projects/new';
    const member = s({ workingDir, deviceLinkDeviceId: 'cloud', agentKind: 'cc' });
    const [project] = groupSessions([], {
      projectAliasMembers: [member],
      persistentRemoteProjects: [{
        workingDir, lastUsedAt: '2026-08-12T08:00:00.000Z', knownAgentKinds: [],
        deviceLinkDeviceId: 'cloud', deviceLinkDeviceName: 'Cloud',
        deviceLinkConnectionStatus: 'connected',
      }],
    }).projects;
    expect(persistentProjectMatchesVendor(project, 'cc')).toBe(true);
    expect(persistentProjectMatchesVendor(project, 'codex')).toBe(false);
  });

  it('preserves an existing Windows UNC key when its registered path uses different casing', () => {
    const workingDir = '//SERVER/Share/Repo';
    const task = s({ workingDir, deviceLinkDeviceId: 'windows' });
    const legacyKey = deviceLinkProjectKey('windows', workingDir);
    const options = {
      projectAliasMembers: [task],
      persistentRemoteProjects: [{
        workingDir: '//server/share/Repo', lastUsedAt: '2026-08-12T08:00:00.000Z', knownAgentKinds: [],
        deviceLinkDeviceId: 'windows', deviceLinkDeviceName: 'Windows',
        deviceLinkConnectionStatus: 'connected' as const,
      }],
      remoteProjectAliases: new Map([['windows', { platform: 'win32', aliases: [] }]]),
    };
    const empty = groupSessions([], { ...options, projectAliasMembers: [] }).projects[0];
    const projects = groupSessions([], options).projects;
    expect(projects).toHaveLength(1);
    expect(projects[0].projectKey).toBe(legacyKey);
    const scope = { localPlatform: 'darwin', remotePlatforms: options.remoteProjectAliases };
    const saved = new Set([empty.projectKey]);
    expect(projectFilterIncludes(saved, legacyKey, scope)).toBe(true);
    expect(gcProjectsAgainstActive([empty.projectKey], [legacyKey], scope)).toEqual([empty.projectKey]);
    expect(visibleSidebarProjects(projects, saved, scope)).toEqual([]);
    expect(pinnedSidebarEntryComparisonKey(pinnedProjectEntryId(empty.projectKey), scope)).toBe(
      pinnedSidebarEntryComparisonKey(pinnedProjectEntryId(legacyKey), scope),
    );
    expect(projectFilterIncludes(saved, legacyKey, 'darwin')).toBe(false);
    expect(projectFilterIncludes(saved, deviceLinkProjectKey('other', workingDir), scope)).toBe(false);
    expect(visibleSidebarProjects(projects, new Set([legacyKey]), 'darwin')).toEqual([]);
    expect(groupSessions([task], options).projects).toHaveLength(1);
    expect(groupSessions([task], { ...options, includeEmptyRemoteProjects: false }).projects[0].projectKey)
      .toBe(legacyKey);
  });

  it('returns empty result for empty input', () => {
    expect(groupSessions([])).toEqual({
      pinned: [],
      dialogues: [],
      unclassified: [],
      projects: [],
    });
  });

  it('keeps a persistent local project after its last session disappears', () => {
    const r = groupSessions([], {
      persistentLocalProjects: [
        {
          workingDir: 'D:\\AIWork\\empty-project\\',
          lastUsedAt: '2026-08-12T08:00:00.000Z',
          knownAgentKinds: [],
        },
      ],
    });

    expect(r.projects).toEqual([
      expect.objectContaining({
        projectKey: 'local:D:/AIWork/empty-project',
        workingDir: 'D:/AIWork/empty-project',
        displayName: 'empty-project',
        sessions: [],
        latestActivityAt: '2026-08-12T08:00:00.000Z',
        isPersistentLocal: true,
      }),
    ]);
  });

  it('merges a persistent local project with its sessions instead of duplicating it', () => {
    const session = s({ workingDir: 'D:\\AIWork\\Project-A' });
    const r = groupSessions([session], {
      persistentLocalProjects: [
        {
          workingDir: 'd:/aiwork/project-a/',
          lastUsedAt: '2026-08-12T08:00:00.000Z',
          knownAgentKinds: ['cc'],
        },
      ],
      localPlatform: 'win32',
    });

    expect(r.projects).toHaveLength(1);
    expect(r.projects[0]).toMatchObject({
      projectKey: 'local:d:/aiwork/project-a',
      workingDir: 'd:/aiwork/project-a',
      sessions: [session],
      isPersistentLocal: true,
    });
  });

  it('keeps stored Windows project selectors when the retained representative uses different casing', () => {
    const projectKey = 'local:D:/AIWork/Project-A';
    const retainedProject = {
      workingDir: 'd:/aiwork/project-a',
      lastUsedAt: '2026-08-12T08:00:00.000Z',
      knownAgentKinds: ['cc'],
    };
    const aliases = new Map([[projectKey, 'Stable project']]);
    const withSession = groupSessions([s({ workingDir: 'D:\\AIWork\\Project-A' })], {
      persistentLocalProjects: [retainedProject],
      projectAliases: aliases,
      localPlatform: 'win32',
    }).projects[0]!;
    const afterDelete = groupSessions([], {
      persistentLocalProjects: [retainedProject],
      projectAliases: aliases,
      localPlatform: 'win32',
    }).projects[0]!;

    expect(afterDelete.projectKey).toBe(withSession.projectKey);
    expect(withSession.workingDir).toBe('d:/aiwork/project-a');
    expect(afterDelete.displayName).toBe('Stable project');
    expect(gcProjectsAgainstActive([projectKey], [afterDelete.projectKey], 'win32')).toEqual([
      projectKey,
    ]);
    expect(normalizeManualProjectOrder([projectKey], [afterDelete.projectKey], 'win32')).toEqual([
      projectKey,
    ]);
    const pinEntry = pinnedProjectEntryId(projectKey);
    expect(
      normalizeManualPinnedOrder(
        [pinEntry],
        [pinnedProjectEntryId(afterDelete.projectKey)],
        (entryId) => pinnedSidebarEntryComparisonKey(entryId, 'win32'),
      ),
    ).toEqual([pinEntry]);
  });

  it('uses the newest stored alias when legacy Windows casing variants coexist', () => {
    const project = groupSessions([], {
      persistentLocalProjects: [
        {
          workingDir: 'd:/école/project-a',
          lastUsedAt: '2026-08-12T08:00:00.000Z',
          knownAgentKinds: [],
        },
      ],
      projectAliases: new Map([
        ['local:D:/École/Project-A', 'Newest alias'],
        ['local:d:/école/project-a', 'Older alias'],
      ]),
      localPlatform: 'win32',
    }).projects[0]!;

    expect(project.displayName).toBe('Newest alias');
  });

  it('does not use directory registration time as matching task activity', () => {
    const projects = [
      {
        workingDir: '/workspace/old',
        lastUsedAt: '2026-07-01T00:00:00.000Z',
        knownAgentKinds: [] as string[],
      },
      {
        workingDir: '/workspace/recent',
        lastUsedAt: '2026-08-10T00:00:00.000Z',
        knownAgentKinds: [] as string[],
      },
    ];

    expect(
      filterPersistentLocalProjectsByLastActivity(
        projects,
        Date.parse('2026-08-01T00:00:00.000Z'),
      ).map((project) => project.workingDir),
    ).toEqual([]);
    expect(filterPersistentLocalProjectsByLastActivity(projects, null)).toBe(projects);
  });

  it('distinguishes a truly empty project from a vendor-mismatched historical project', () => {
    const deletedCcSession = s({
      workingDir: '/workspace/cc-only',
      agentKind: 'cc',
      status: 'deleted',
    });
    const visibleSessionsAfterDeletion = [deletedCcSession].filter(
      (session) => session.status !== 'deleted',
    );
    const persistent = buildPersistentLocalProjects(
      [
        {
          path: '/workspace/cc-only',
          lastUsedAt: '2026-08-12T08:00:00.000Z',
          knownAgentKinds: ['cc'],
        },
        { path: '/workspace/truly-empty', lastUsedAt: '2026-08-12T07:00:00.000Z' },
      ],
      visibleSessionsAfterDeletion,
      'linux',
    );
    const grouped = groupSessions([], { persistentLocalProjects: persistent });
    const ccOnly = grouped.projects.find((project) => project.workingDir.endsWith('/cc-only'))!;
    const trulyEmpty = grouped.projects.find((project) =>
      project.workingDir.endsWith('/truly-empty'),
    )!;

    expect(ccOnly.persistentKnownAgentKinds).toEqual(['cc']);
    expect(persistentProjectMatchesVendor(ccOnly, 'codex')).toBe(false);
    expect(persistentProjectMatchesVendor(ccOnly, 'cc')).toBe(true);
    expect(trulyEmpty.persistentKnownAgentKinds).toEqual([]);
    expect(persistentProjectMatchesVendor(trulyEmpty, 'codex')).toBe(true);
  });

  it('combines last-activity and vendor filtering without inventing mismatched empty shells', () => {
    const persistent = buildPersistentLocalProjects(
      [
        { path: '/workspace/cc-recent', lastUsedAt: '2026-08-12T08:00:00.000Z' },
        { path: '/workspace/empty-recent', lastUsedAt: '2026-08-12T07:00:00.000Z' },
        { path: '/workspace/empty-old', lastUsedAt: '2026-07-01T00:00:00.000Z' },
      ],
      [s({ workingDir: '/workspace/cc-recent', agentKind: 'cc' })],
      'linux',
    );
    const activityFiltered = filterPersistentLocalProjectsByLastActivity(
      persistent,
      Date.parse('2026-08-01T00:00:00.000Z'),
    );
    const visibleForCodex = groupSessions([], {
      persistentLocalProjects: activityFiltered,
    }).projects.filter((project) => persistentProjectMatchesVendor(project, 'codex'));

    expect(visibleForCodex).toEqual([]);
  });

  it('retains projects introduced by matching tasks even when directory activity is old', () => {
    const persistent = [
      {
        workingDir: '/workspace/matching',
        lastUsedAt: '2026-01-01T00:00:00.000Z',
        knownAgentKinds: [],
      },
      {
        workingDir: '/workspace/empty',
        lastUsedAt: '2026-08-12T00:00:00.000Z',
        knownAgentKinds: [],
      },
    ];
    const task = s({ workingDir: '/workspace/matching', updatedAt: '2026-08-12T00:00:00.000Z' });
    const filtered = groupSessions([task], {
      persistentLocalProjects: filterPersistentLocalProjectsByLastActivity(
        persistent,
        Date.parse('2026-08-05T00:00:00.000Z'),
      ),
    });
    expect(filtered.projects.map((project) => project.workingDir)).toEqual(['/workspace/matching']);
    expect(filtered.projects[0]?.sessions).toEqual([task]);
    expect(
      groupSessions([], {
        persistentLocalProjects: filterPersistentLocalProjectsByLastActivity(persistent, null),
      }).projects,
    ).toHaveLength(2);
  });

  it.each([
    ['D:/Work/Repo', 'd:/work/repo'],
    ['//Server/Share/École', '//server/share/école'],
  ])('groups Windows case variants under an activity filter: %s', (first, second) => {
    const tasks = [
      s({ workingDir: first, updatedAt: '2026-08-12T00:00:00.000Z' }),
      s({ workingDir: second, updatedAt: '2026-08-11T00:00:00.000Z' }),
    ];
    const persistent = [
      { workingDir: first.toUpperCase(), lastUsedAt: tasks[0].updatedAt, knownAgentKinds: [] },
    ];
    const result = groupSessions(tasks, {
      localPlatform: 'win32',
      persistentLocalProjects: filterPersistentLocalProjectsByLastActivity(
        persistent,
        Date.parse('2026-08-05T00:00:00.000Z'),
      ),
    });
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0].sessions).toEqual(tasks);
    expect(result.projects[0].workingDir).toBe(first);
    expect(
      findProjectRepresentativeKey(result.projects, `local:${first.toUpperCase()}`, 'win32'),
    ).toBe(result.projects[0].projectKey);
  });

  it('keeps POSIX casing and remote identities distinct without persistent seeds', () => {
    const result = groupSessions(
      [
        s({ workingDir: '/Work/Repo' }),
        s({ workingDir: '/work/repo' }),
        s({ workingDir: '/work/repo', remoteHostId: 'host-a' }),
        s({ workingDir: '/work/repo', remoteHostId: 'host-b' }),
      ],
      { localPlatform: 'linux' },
    );
    expect(result.projects).toHaveLength(4);
  });

  it('does not let an older session regress retained project activity', () => {
    const retainedLastUsedAt = '2026-08-12T08:00:00.000Z';
    const grouped = groupSessions(
      [
        s({
          workingDir: '/workspace/project-a',
          userSendAt: '2026-08-01T08:00:00.000Z',
          updatedAt: '2026-08-01T08:00:00.000Z',
        }),
      ],
      {
        persistentLocalProjects: [
          {
            workingDir: '/workspace/project-a',
            lastUsedAt: retainedLastUsedAt,
            knownAgentKinds: ['cc'],
          },
        ],
      },
    );

    expect(grouped.projects[0]?.latestActivityAt).toBe(retainedLastUsedAt);
  });

  it('can keep an individually pinned conversation in the project catalogue', () => {
    const pinned = s({
      id: 'pinned-in-project',
      workingDir: '/workspace/project-a',
      pinnedAt: '2026-07-01T00:00:00.000Z',
    });

    expect(groupSessions([pinned]).projects).toEqual([]);

    const catalogue = groupSessions([pinned], { includePinnedInProjects: true });
    expect(catalogue.pinned.map((session) => session.id)).toEqual(['pinned-in-project']);
    expect(catalogue.projects).toHaveLength(1);
    expect(catalogue.projects[0]?.projectKey).toBe('local:/workspace/project-a');
    expect(catalogue.projects[0]?.sessions.map((session) => session.id)).toEqual([
      'pinned-in-project',
    ]);
  });

  it('groups 1000 same-basename projects with stable display names', () => {
    const many = Array.from({ length: 1000 }, (_, i) =>
      s({
        id: `perf-${i}`,
        workingDir: `/workspace/team-${String(i).padStart(4, '0')}/app`,
        createdAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        updatedAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        _count: { messages: 1 },
      }),
    );

    const r = groupSessions(many);

    expect(r.projects).toHaveLength(1000);
    expect(r.projects.find((p) => p.workingDir === '/workspace/team-0999/app')?.displayName).toBe(
      'team-0999/app',
    );
    expect(r.projects.find((p) => p.workingDir === '/workspace/team-0000/app')?.displayName).toBe(
      'app',
    );
  });

  it('puts pinned sessions in `pinned`, sorted by pinnedAt desc', () => {
    const a = s({ title: 'a', pinnedAt: '2026-04-19T00:00:00.000Z' });
    const b = s({ title: 'b', pinnedAt: '2026-04-20T00:00:00.000Z' });
    const r = groupSessions([a, b]);
    expect(r.pinned.map((x) => x.title)).toEqual(['b', 'a']);
    expect(r.dialogues).toEqual([]);
    expect(r.unclassified).toEqual([]);
    expect(r.projects).toEqual([]);
  });

  it('puts sessions without workingDir in `unclassified`, sorted by updatedAt desc', () => {
    const a = s({ title: 'a', workingDir: null, updatedAt: '2026-04-19T00:00:00.000Z' });
    const b = s({ title: 'b', workingDir: '   ', updatedAt: '2026-04-20T00:00:00.000Z' });
    const r = groupSessions([a, b]);
    expect(r.unclassified.map((x) => x.title)).toEqual(['b', 'a']);
  });

  it('groups Windows slash variants under the same project identity', () => {
    const registrySession = s({
      title: 'registry',
      workingDir: 'D:\\Project-001',
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const newSession = s({
      title: 'new',
      workingDir: 'D:/Project-001',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });

    const r = groupSessions([registrySession, newSession]);

    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].projectKey).toBe('local:D:/Project-001');
    expect(r.projects[0].workingDir).toBe('D:/Project-001');
    expect(r.projects[0].sessions.map((x) => x.title)).toEqual(['new', 'registry']);
  });

  it('groups by normalized workingDir', () => {
    const a = s({
      title: 'a',
      workingDir: 'D:\\AIWork\\xdt-maker',
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const b = s({
      title: 'b',
      workingDir: 'D:/AIWork/xdt-maker/',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const c = s({
      title: 'c',
      workingDir: '/Users/me/claude-mem',
      updatedAt: '2026-04-18T00:00:00.000Z',
    });
    const r = groupSessions([a, b, c]);
    expect(r.projects.length).toBe(2);
    const xdt = r.projects.find((p) => p.displayName === 'xdt-maker');
    const mem = r.projects.find((p) => p.displayName === 'claude-mem');
    expect(xdt?.sessions.map((x) => x.title)).toEqual(['b', 'a']);
    expect(mem?.sessions.map((x) => x.title)).toEqual(['c']);
  });

  it('keeps remote sessions from different hosts in separate projects', () => {
    const a = s({
      title: 'a',
      workingDir: '/repo',
      remoteHostId: 'host-a',
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const b = s({
      title: 'b',
      workingDir: '/repo',
      remoteHostId: 'host-b',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const r = groupSessions([a, b]);
    expect(r.projects).toHaveLength(2);
    expect(r.projects.map((p) => p.projectKey).sort()).toEqual([
      'remote:host-a:/repo',
      'remote:host-b:/repo',
    ]);
  });

  it('keeps legacy bare keys readable as local projects', () => {
    const a = s({
      title: 'a',
      workingDir: '/repo',
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const r = groupSessions([a]);
    expect(r.projects[0]?.projectKey).toBe('local:/repo');
    expect(r.projects[0]?.scope).toBe('local');
  });

  it('orders projects by latestActivityAt desc', () => {
    const a = s({ workingDir: '/p/alpha', updatedAt: '2026-04-19T00:00:00.000Z' });
    const b = s({ workingDir: '/p/beta', updatedAt: '2026-04-20T00:00:00.000Z' });
    const c = s({ workingDir: '/p/gamma', updatedAt: '2026-04-18T00:00:00.000Z' });
    const r = groupSessions([a, b, c]);
    expect(r.projects.map((p) => p.displayName)).toEqual(['beta', 'alpha', 'gamma']);
  });

  it('disambiguates same-basename projects: earliest createdAt keeps basename, others get parent', () => {
    const a = s({
      workingDir: '/Users/sam/xdt-maker',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const b = s({
      workingDir: '/workspace/xdt-maker',
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const r = groupSessions([a, b]);
    const aNode = r.projects.find((p) => p.workingDir === '/Users/sam/xdt-maker');
    const bNode = r.projects.find((p) => p.workingDir === '/workspace/xdt-maker');
    expect(aNode?.displayName).toBe('xdt-maker');
    expect(aNode?.segments).toBe(1);
    expect(bNode?.displayName).toBe('workspace/xdt-maker');
    expect(bNode?.segments).toBe(2);
  });

  it('same-basename: keeps the project containing the earliest-created session as the basename winner', () => {
    const a1 = s({
      workingDir: '/foo/proj',
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-15T00:00:00.000Z',
    });
    const a2 = s({
      workingDir: '/foo/proj',
      createdAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const b = s({
      workingDir: '/bar/proj',
      createdAt: '2026-04-05T00:00:00.000Z',
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const r = groupSessions([a1, a2, b]);
    const fooNode = r.projects.find((p) => p.workingDir === '/foo/proj');
    const barNode = r.projects.find((p) => p.workingDir === '/bar/proj');
    expect(fooNode?.displayName).toBe('proj');
    expect(barNode?.displayName).toBe('bar/proj');
  });

  it('same-basename: createdAt tie falls back to dir lexicographic order', () => {
    const a = s({
      workingDir: '/z/proj',
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-10T00:00:00.000Z',
    });
    const b = s({
      workingDir: '/a/proj',
      createdAt: '2026-04-10T00:00:00.000Z',
      updatedAt: '2026-04-09T00:00:00.000Z',
    });
    const r = groupSessions([a, b]);
    const aNode = r.projects.find((p) => p.workingDir === '/a/proj');
    const zNode = r.projects.find((p) => p.workingDir === '/z/proj');
    expect(aNode?.displayName).toBe('proj');
    expect(zNode?.displayName).toBe('z/proj');
  });

  it('keeps pinned out of project groups even if workingDir present', () => {
    const a = s({ workingDir: '/p/foo', pinnedAt: '2026-04-20T00:00:00.000Z' });
    const b = s({ workingDir: '/p/foo', updatedAt: '2026-04-19T00:00:00.000Z' });
    const r = groupSessions([a, b]);
    expect(r.pinned).toHaveLength(1);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toHaveLength(1);
    expect(r.projects[0].sessions[0]).toBe(b);
  });

  it('handles all-pinned input', () => {
    const a = s({ pinnedAt: '2026-04-20T00:00:00.000Z' });
    const b = s({ pinnedAt: '2026-04-19T00:00:00.000Z' });
    const r = groupSessions([a, b]);
    expect(r.pinned).toHaveLength(2);
    expect(r.dialogues).toEqual([]);
    expect(r.unclassified).toEqual([]);
    expect(r.projects).toEqual([]);
  });

  it('keeps dialogue sessions out of project groups even when workingDir is set', () => {
    const dialogue = s({
      title: 'imported dialogue',
      workingDir: '/Users/me/Documents/Codex/2026-05-12/new-chat',
      workspaceKind: 'dialogue',
      _count: { messages: 3 },
    });
    const project = s({
      title: 'real project',
      workingDir: '/Users/me/work/app',
      _count: { messages: 2 },
    });

    const r = groupSessions([dialogue, project]);

    expect(r.dialogues).toEqual([dialogue]);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toEqual([project]);
  });

  it('treats a project session moved to dialogue as dialogue while preserving workingDir', () => {
    const moved = s({
      title: 'moved session',
      workingDir: '/Users/me/work/app',
      workspaceKind: 'dialogue',
      _count: { messages: 4 },
    });

    const r = groupSessions([moved]);

    expect(r.dialogues).toEqual([moved]);
    expect(r.dialogues[0].workingDir).toBe('/Users/me/work/app');
    expect(r.unclassified).toEqual([]);
    expect(r.projects).toEqual([]);
  });

  it('puts local no-folder dialogue sessions into the dialogue section', () => {
    const dialogue = s({
      title: 'local dialogue',
      workingDir: null,
      workspaceKind: 'dialogue',
      userSendAt: '2026-04-20T00:00:00.000Z',
      _count: { messages: 1 },
    });

    const r = groupSessions([dialogue]);

    expect(r.dialogues).toEqual([dialogue]);
    expect(r.unclassified).toEqual([]);
    expect(r.projects).toEqual([]);
  });

  it('keeps null-userSendAt draft in unclassified even when workingDir is set', () => {
    const draft = s({ workingDir: '/p/foo', userSendAt: null });
    const real = s({ workingDir: '/p/foo' });
    const r = groupSessions([draft, real]);
    expect(r.unclassified).toHaveLength(1);
    expect(r.unclassified[0]).toBe(draft);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toHaveLength(1);
    expect(r.projects[0].sessions[0]).toBe(real);
  });

  it.each(['local', 'remote'])('groups a %s dedicated project session before its first message and leaves manual drafts outside', (scope) => {
    const folder = { workingDir: '/p/repo', lastUsedAt: '2026-01-01T00:00:00.000Z', knownAgentKinds: ['cc'] };
    const device = {
      deviceLinkDeviceId: 'host-a',
      deviceLinkDeviceName: 'Host A',
      deviceLinkConnectionStatus: 'connected' as const,
    };
    const empty = {
      source: 'desktop' as const, workspaceKind: 'project' as const, userSendAt: null, _count: { messages: 0 },
      workingDir: folder.workingDir, projectDir: folder.workingDir, ...(scope === 'remote' ? device : {}),
    };
    const draft = s(empty);
    const dedicated = s({
      ...empty,
      createdBySession: { kind: 'session', sessionId: 'buddy-source', botId: 'buddy', messageClientId: 'message-1' },
    });
    const result = groupSessions([draft, dedicated], scope === 'remote'
      ? { persistentRemoteProjects: [{ ...folder, ...device }] }
      : { persistentLocalProjects: [folder] });

    expect(result.unclassified).toEqual([draft]);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({
      projectKey: scope === 'remote' ? 'device:host-a:/p/repo' : 'local:/p/repo',
      sessions: [dedicated],
    });
  });

  it('keeps origin-linked empty sessions without a project in their original sections', () => {
    const createdBySession = { kind: 'session' as const, sessionId: 'buddy-source' };
    const empty = { createdBySession, userSendAt: null, _count: { messages: 0 } };
    const unbound = s({ ...empty, workspaceKind: 'project' });
    const dialogue = s({ ...empty, workspaceKind: 'dialogue', workingDir: '/dialogues/dedicated' });

    const result = groupSessions([unbound, dialogue]);

    expect(result.unclassified).toEqual([unbound]);
    expect(result.dialogues).toEqual([dialogue]);
    expect(result.projects).toEqual([]);
  });

  it('places the new-task page\'s unsent task under its chosen project', () => {
    const unsent = s({ workingDir: '/p/foo', userSendAt: null });
    const otherDraft = s({ workingDir: '/p/foo', userSendAt: null });
    const r = groupSessions([unsent, otherDraft], { provisionalDraftTaskId: unsent.id });
    expect(r.unclassified).toEqual([otherDraft]);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toEqual([unsent]);
  });

  it('treats null-userSendAt with messages>0 as non-draft (SDK echo failure fallback)', () => {
    const orphan = s({
      workingDir: '/p/foo',
      userSendAt: null,
      _count: { messages: 3 },
    });
    const r = groupSessions([orphan]);
    expect(r.unclassified).toHaveLength(0);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions[0]).toBe(orphan);
  });

  it('keeps zero-message scheduler/plugin sessions in their project group (draft exemption)', () => {
    const scheduler = s({ workingDir: '/p/auto', userSendAt: null, source: 'scheduler' });
    const plugin = s({ workingDir: '/p/auto', userSendAt: null, source: 'plugin' });
    const r = groupSessions([scheduler, plugin]);
    expect(r.unclassified).toHaveLength(0);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toHaveLength(2);
  });

  it('allows manually imported external sessions to create standalone projects', () => {
    const importedCodex = s({
      id: 'codex-019dcd5a-6e54-7960-95e0-aa68117a28d1',
      agentKind: 'codex',
      workingDir: '/p/external-only',
      _count: { messages: 3 },
    });
    const importedClaude = s({
      id: 'claude-15356275-b340-401f-abd1-3bc2bd4824c5',
      agentKind: 'cc',
      workingDir: '/p/claude-only',
      _count: { messages: 2 },
    });

    const r = groupSessions([importedCodex, importedClaude]);

    expect(r.unclassified).toEqual([]);
    expect(r.projects.map((p) => p.workingDir).sort()).toEqual([
      '/p/claude-only',
      '/p/external-only',
    ]);
  });

  it('attaches imported external sessions to an existing native project dir', () => {
    const native = s({
      id: 'native-session',
      workingDir: '/p/xdt-maker',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const imported = s({
      id: 'codex-019dcd5a-6e54-7960-95e0-aa68117a28d1',
      agentKind: 'codex',
      workingDir: '/p/xdt-maker',
      updatedAt: '2026-04-19T00:00:00.000Z',
      _count: { messages: 5 },
    });

    const r = groupSessions([native, imported]);

    expect(r.unclassified).toEqual([]);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toEqual([native, imported]);
  });

  it('groups imported Codex worktree sessions under the base project without changing the session cwd', () => {
    const native = s({
      id: 'native-session',
      workingDir: 'D:\\AI\\tl_web_agent',
      updatedAt: '2026-05-26T02:00:00.000Z',
    });
    const imported = s({
      id: 'codex-019e622b-a420-78e3-8e43-a9fcf9bf2ca8',
      agentKind: 'codex',
      workingDir: '\\\\?\\D:\\AI\\tl_web_agent\\.worktrees\\cx-20260526-104440',
      updatedAt: '2026-05-26T03:00:00.000Z',
      _count: { messages: 5 },
    });

    const r = groupSessions([native, imported]);

    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].workingDir).toBe('D:/AI/tl_web_agent');
    expect(r.projects[0].displayName).toBe('tl_web_agent');
    expect(r.projects[0].sessions).toEqual([imported, native]);
    expect(r.projects[0].sessions[0].workingDir).toBe(
      '\\\\?\\D:\\AI\\tl_web_agent\\.worktrees\\cx-20260526-104440',
    );
  });

  it('falls back to updatedAt when userSendAt is null but workingDir present', () => {
    const a = s({
      workingDir: '/p/alpha',
      userSendAt: null,
      updatedAt: '2026-04-19T00:00:00.000Z',
    });
    const b = s({
      workingDir: '/p/beta',
      userSendAt: '2026-04-18T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
    });
    const r = groupSessions([a, b]);
    expect(r.unclassified).toHaveLength(1);
    expect(r.unclassified[0]).toBe(a);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].displayName).toBe('beta');
  });

  describe('status-then-time ordering (filter=all)', () => {
    it('within a project: active sessions sit above archived; each group time-sorted', () => {
      const archivedNew = s({
        title: 'arch-new',
        workingDir: '/p/proj',
        status: 'archived',
        updatedAt: '2026-04-21T00:00:00.000Z',
      });
      const activeOld = s({
        title: 'act-old',
        workingDir: '/p/proj',
        status: 'active',
        updatedAt: '2026-04-15T00:00:00.000Z',
      });
      const archivedOld = s({
        title: 'arch-old',
        workingDir: '/p/proj',
        status: 'archived',
        updatedAt: '2026-04-10T00:00:00.000Z',
      });
      const activeNew = s({
        title: 'act-new',
        workingDir: '/p/proj',
        status: 'active',
        updatedAt: '2026-04-20T00:00:00.000Z',
      });
      const r = groupSessions([archivedNew, activeOld, archivedOld, activeNew]);
      expect(r.projects).toHaveLength(1);
      expect(r.projects[0].sessions.map((x) => x.title)).toEqual([
        'act-new',
        'act-old',
        'arch-new',
        'arch-old',
      ]);
    });

    it('unclassified: active above archived', () => {
      const a1 = s({
        title: 'arch',
        workingDir: null,
        status: 'archived',
        updatedAt: '2026-04-21T00:00:00.000Z',
      });
      const a2 = s({
        title: 'active',
        workingDir: null,
        status: 'active',
        updatedAt: '2026-04-15T00:00:00.000Z',
      });
      const r = groupSessions([a1, a2]);
      expect(r.unclassified.map((x) => x.title)).toEqual(['active', 'arch']);
    });

    it('pinned: active above archived (same status keeps pinnedAt desc)', () => {
      const a = s({
        title: 'arch-pin',
        status: 'archived',
        pinnedAt: '2026-04-21T00:00:00.000Z',
      });
      const b = s({
        title: 'act-pin-old',
        status: 'active',
        pinnedAt: '2026-04-10T00:00:00.000Z',
      });
      const c = s({
        title: 'act-pin-new',
        status: 'active',
        pinnedAt: '2026-04-15T00:00:00.000Z',
      });
      const r = groupSessions([a, b, c]);
      expect(r.pinned.map((x) => x.title)).toEqual(['act-pin-new', 'act-pin-old', 'arch-pin']);
    });

    it('Mac 路径与父级不同的 Windows 路径分别归为独立 project', () => {
      const mac = s({
        workingDir: '/Users/foo/proj',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-19T00:00:00.000Z',
      });
      const win = s({
        workingDir: 'C:\\Work\\proj',
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-20T00:00:00.000Z',
      });
      const r = groupSessions([mac, win]);
      expect(r.projects).toHaveLength(2);
      const macNode = r.projects.find((p) => p.workingDir === '/Users/foo/proj');
      const winNode = r.projects.find((p) => p.workingDir === 'C:/Work/proj');
      expect(macNode?.displayName).toBe('proj');
      expect(macNode?.segments).toBe(1);
      expect(winNode?.displayName).toBe('Work/proj');
      expect(winNode?.segments).toBe(2);
    });

    it('Mac 路径与同尾 Windows 路径 (`/Users/foo/proj` vs `C:\\Users\\foo\\proj`) 追溯到 drive 段消歧', () => {
      const mac = s({
        workingDir: '/Users/foo/proj',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-19T00:00:00.000Z',
      });
      const win = s({
        workingDir: 'C:\\Users\\foo\\proj',
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-20T00:00:00.000Z',
      });
      const r = groupSessions([mac, win]);
      expect(r.projects).toHaveLength(2);
      const macNode = r.projects.find((p) => p.workingDir === '/Users/foo/proj');
      const winNode = r.projects.find((p) => p.workingDir === 'C:/Users/foo/proj');
      expect(macNode?.displayName).toBe('proj');
      expect(macNode?.segments).toBe(1);
      expect(winNode?.displayName).toBe('C:/Users/foo/proj');
      expect(winNode?.segments).toBe(4);
    });

    it('多条全 Windows 路径 session 在同一 drive 下正常分组', () => {
      const a = s({
        workingDir: 'C:\\Users\\foo\\proj',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-20T00:00:00.000Z',
      });
      const b = s({
        workingDir: 'C:\\workspace\\proj\\',
        createdAt: '2026-04-10T00:00:00.000Z',
        updatedAt: '2026-04-19T00:00:00.000Z',
      });
      const r = groupSessions([a, b]);
      expect(r.projects).toHaveLength(2);
      const aNode = r.projects.find((p) => p.workingDir === 'C:/Users/foo/proj');
      const bNode = r.projects.find((p) => p.workingDir === 'C:/workspace/proj');
      expect(aNode?.displayName).toBe('proj');
      expect(bNode?.displayName).toBe('workspace/proj');
    });

    it('project-level latestUpdatedAt 仍取真实最新（不被 active-first 污染）', () => {
      const aActive = s({
        workingDir: '/p/alpha',
        status: 'active',
        updatedAt: '2026-04-10T00:00:00.000Z',
      });
      const aArchived = s({
        workingDir: '/p/alpha',
        status: 'archived',
        updatedAt: '2026-04-21T00:00:00.000Z',
      });
      const bActive = s({
        workingDir: '/p/beta',
        status: 'active',
        updatedAt: '2026-04-19T00:00:00.000Z',
      });
      const r = groupSessions([aActive, aArchived, bActive]);
      expect(r.projects.map((p) => p.displayName)).toEqual(['alpha', 'beta']);
    });
  });
});

describe('device-link remote projects', () => {
  it('deviceLinkProjectKey uses an isolated device: prefix and normalizes workingDir', () => {
    expect(deviceLinkProjectKey('dev-B', '/Users/bob/proj/')).toBe('device:dev-B:/Users/bob/proj');
    expect(deviceLinkProjectKey('dev-B', 'C:\\work\\app')).toBe('device:dev-B:C:/work/app');
    expect(deviceLinkProjectKey('a:b/c', '/p')).toBe('device:a%3Ab%2Fc:/p');
  });

  it('groups device-link sessions as remote scope with device: key, carrying device identity', () => {
    const sess = s({
      workingDir: '/Users/bob/proj',
      deviceLinkDeviceId: 'dev-B',
      deviceLinkDeviceName: 'Bob 的 Mac',
    });
    const r = groupSessions([sess]);
    expect(r.projects).toHaveLength(1);
    const p = r.projects[0];
    expect(p.projectKey).toBe('device:dev-B:/Users/bob/proj');
    expect(p.scope).toBe('remote');
    expect(p.deviceLinkDeviceId).toBe('dev-B');
    expect(p.deviceLinkDeviceName).toBe('Bob 的 Mac');
    expect(p.deviceLinkConnectionStatus).toBe('connected');
    expect(p.remoteHostId).toBeNull();
    expect(p.displayName).toBe('proj');
  });

  it('carries disconnected device-link status into the project node', () => {
    const sess = s({
      workingDir: '/Users/bob/proj',
      deviceLinkDeviceId: 'dev-B',
      deviceLinkDeviceName: 'Bob 的 Mac',
      deviceLinkConnectionStatus: 'disconnected',
    });
    const p = groupSessions([sess]).projects[0];
    expect(p.deviceLinkConnectionStatus).toBe('disconnected');
  });

  it('does NOT collapse same workingDir across local / SSH / device-link into one project', () => {
    const local = s({ workingDir: '/p/app' });
    const ssh = s({ workingDir: '/p/app', remoteHostId: 'my-ssh-host' });
    const devB = s({
      workingDir: '/p/app',
      deviceLinkDeviceId: 'dev-B',
      deviceLinkDeviceName: 'B',
    });
    const devC = s({
      workingDir: '/p/app',
      deviceLinkDeviceId: 'dev-C',
      deviceLinkDeviceName: 'C',
    });
    const r = groupSessions([local, ssh, devB, devC]);
    const keys = r.projects.map((p) => p.projectKey).sort();
    expect(keys).toEqual(
      [
        'local:/p/app',
        projectIdentityKey('remote', '/p/app', 'my-ssh-host'),
        'device:dev-B:/p/app',
        'device:dev-C:/p/app',
      ].sort(),
    );
    const devProj = r.projects.find((p) => p.projectKey === 'device:dev-B:/p/app');
    if (!devProj) throw new Error('expected device-link project');
    expect(devProj.deviceLinkDeviceId).toBe('dev-B');
    expect(devProj.remoteHostId).toBeNull();
    const sshProj = r.projects.find((p) => p.remoteHostId === 'my-ssh-host');
    if (!sshProj) throw new Error('expected SSH project');
    expect(sshProj.deviceLinkDeviceId).toBeNull();
  });

  it('two device-link sessions on the same device+workdir group together', () => {
    const a = s({ workingDir: '/p/app', deviceLinkDeviceId: 'dev-B', deviceLinkDeviceName: 'B' });
    const b = s({ workingDir: '/p/app', deviceLinkDeviceId: 'dev-B', deviceLinkDeviceName: 'B' });
    const r = groupSessions([a, b]);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0].sessions).toHaveLength(2);
  });

  it('normalizeProjectKey round-trips a device: key', () => {
    expect(normalizeProjectKey('device:dev-B:/Users/bob/proj/')).toBe(
      'device:dev-B:/Users/bob/proj',
    );
    expect(normalizeProjectKey('device:a%3Ab:/p')).toBe('device:a%3Ab:/p');
    expect(normalizeProjectKey('device:dev-B')).toBeNull();
  });
});

describe('pinnedSessionIdsInDisplayOrder（拖拽 baseline:与置顶段同序 status→pinnedAt desc，含归档）', () => {
  it('取全部置顶(含归档,active 在前),按 status→pinnedAt desc 排,排除未置顶', () => {
    const sessions = [
      s({ id: 'p-old', pinnedAt: '2026-01-01T00:00:00.000Z' }),
      s({ id: 'unpinned', pinnedAt: null }),
      s({ id: 'p-new', pinnedAt: '2026-03-01T00:00:00.000Z' }),
      s({ id: 'p-archived', pinnedAt: '2026-02-01T00:00:00.000Z', status: 'archived' }),
      s({ id: 'p-mid', pinnedAt: '2026-02-15T00:00:00.000Z' }),
    ];
    expect(pinnedSessionIdsInDisplayOrder(sessions)).toEqual([
      'p-new',
      'p-mid',
      'p-old',
      'p-archived',
    ]);
  });

  it('本地 + 远程置顶合并后统一按 pinnedAt desc 排(不分本地 / 远程)', () => {
    const sessions = [
      s({ id: 'local-old', pinnedAt: '2026-01-01T00:00:00.000Z' }),
      s({ id: 'remote-new', pinnedAt: '2026-05-01T00:00:00.000Z', deviceLinkDeviceId: 'dev-a' }),
    ];
    expect(pinnedSessionIdsInDisplayOrder(sessions)).toEqual(['remote-new', 'local-old']);
  });

  it('无置顶 → 空数组', () => {
    expect(pinnedSessionIdsInDisplayOrder([s({ pinnedAt: null })])).toEqual([]);
  });
});

it('groups a group lane under its buddy before the first message without changing its cwd', () => {
  const lane = { ...s({ workingDir: '/group/repo', projectDir: '/group/repo', workspaceKind: 'dialogue', userSendAt: null }),
    source: 'bot' as const, companion: { id: 'buddy', role: 'group', taskProjectDir: '/buddy/workspace' }, _count: { messages: 0 } };
  const result = groupSessions([lane]);
  expect(result.dialogues).toHaveLength(0);
  expect(result.unclassified).toHaveLength(0);
  expect(result.projects[0].workingDir).toBe('/buddy/workspace');
  expect(result.projects[0].sessions[0].workingDir).toBe('/group/repo');
});

it('excludes active and archived Orca workers from projects, dialogues, unclassified, and pinned rows', () => {
  const lead = s({ id: 'lead', workingDir: '/repos/app', orcaRole: 'lead' });
  const activeWorker = s({
    id: 'worker-active',
    workingDir: '/tmp/eval-runs/uuid-active',
    orcaRole: 'worker',
    status: 'active',
  });
  const archivedWorker = s({
    id: 'worker-archived',
    workingDir: '/tmp/eval-runs/uuid-archived',
    orcaRole: 'worker',
    status: 'archived',
    pinnedAt: '2026-06-01T00:00:00.000Z',
  });
  const dialogueWorker = s({
    id: 'worker-dialogue',
    workingDir: '/dialogues/lead/eval-runs/uuid-dialogue',
    workspaceKind: 'dialogue',
    orcaRole: 'worker',
    status: 'archived',
  });
  const result = groupSessions([lead, activeWorker, archivedWorker, dialogueWorker], {
    includePinnedInProjects: true,
  });
  expect(result.projects.map(p => p.workingDir)).toEqual(['/repos/app']);
  expect(result.projects[0].sessions.map(item => item.id)).toEqual(['lead']);
  expect(result.dialogues).toHaveLength(0);
  expect(result.unclassified).toHaveLength(0);
  expect(result.pinned).toHaveLength(0);
});

it('attaches archived Worker IDs to existing local projects for scoped search without creating standalone projects', () => {
  const lead = s({ id: 'lead-1', workingDir: 'C:/Repos/App', orcaRole: 'lead' });
  const archivedProjectWorker = s({
    id: 'worker-archived-in-project',
    workingDir: 'c:/repos/app/packages/sub',
    projectDir: 'c:/repos/app',
    orcaRole: 'worker',
    status: 'archived',
  });
  const archivedRemoteWorker = s({
    id: 'worker-archived-remote-in-project',
    workingDir: 'c:/repos/app',
    projectDir: 'c:/repos/app',
    status: 'archived',
    orcaRemoteLead: {
      leadDeviceId: 'lead-device',
      leadDeviceName: 'Lead device',
      leadSessionId: 'lead-session',
      leadTitle: 'Lead',
      workerLabel: 'developer',
    },
  });
  const activeProjectWorker = s({
    id: 'worker-active-in-project',
    workingDir: 'c:/repos/app',
    orcaRole: 'worker',
    status: 'active',
  });
  const activeRemoteWorker = s({
    id: 'worker-active-remote-in-project',
    workingDir: 'c:/repos/app',
    projectDir: 'c:/repos/app',
    status: 'active',
    orcaRemoteLead: {
      leadDeviceId: 'lead-device',
      leadDeviceName: 'Lead device',
      leadSessionId: 'lead-session',
      leadTitle: 'Lead',
      workerLabel: 'developer',
    },
  });
  const archivedOrphanWorker = s({
    id: 'worker-archived-orphan',
    workingDir: 'C:/Temp/eval-runs/uuid-99',
    orcaRole: 'worker',
    status: 'archived',
  });
  const archivedDialogueWorker = s({
    id: 'worker-archived-dialogue',
    workingDir: 'C:/Repos/App',
    workspaceKind: 'dialogue',
    orcaRole: 'worker',
    status: 'archived',
  });
  const all = [
    lead,
    archivedProjectWorker,
    archivedRemoteWorker,
    activeProjectWorker,
    activeRemoteWorker,
    archivedOrphanWorker,
    archivedDialogueWorker,
  ];
  const grouped = groupSessions(all.filter(isTaskListSession), { localPlatform: 'win32' });
  const searchable = attachArchivedWorkerSearchSessionIds(grouped.projects, all, 'win32');

  expect(searchable).toHaveLength(1);
  expect(searchable[0].sessions.map(item => item.id)).toEqual(['lead-1']);
  expect(projectSearchSessionIds(searchable[0])).toEqual([
    'lead-1',
    'worker-archived-in-project',
    'worker-archived-remote-in-project',
  ]);
});

describe('hideEmptyProjects view filtering', () => {
  it('hides empty local projects while preserving custom display name across status switches, restore, and new tasks', () => {
    const workingDir = '/repos/custom-app';
    const projectKey = 'local:/repos/custom-app';
    const aliases = new Map([[projectKey, 'Custom App']]);
    const persistent = [{ workingDir, lastUsedAt: '2026-10-01T00:00:00Z', knownAgentKinds: ['cc'] }];
    const archivedTask = s({ id: 'archived-1', workingDir, status: 'archived' });

    const defaultActive = groupSessions([], { projectAliases: aliases, persistentLocalProjects: persistent });
    expect(filterSidebarProjectNodes(defaultActive.projects, { hideEmptyProjects: false }).map((p) => [p.projectKey, p.displayName, p.sessions.length])).toEqual([
      [projectKey, 'Custom App', 0],
    ]);

    const hiddenActive = groupSessions([], {
      projectAliases: aliases,
      persistentLocalProjects: persistent,
      includeEmptyLocalProjects: false,
    });
    expect(filterSidebarProjectNodes(hiddenActive.projects, { hideEmptyProjects: true })).toEqual([]);

    const archivedView = groupSessions([archivedTask], {
      projectAliases: aliases,
      persistentLocalProjects: persistent,
      includeEmptyLocalProjects: false,
    });
    expect(filterSidebarProjectNodes(archivedView.projects, { hideEmptyProjects: true }).map((p) => [p.projectKey, p.displayName, p.sessions.map((row) => row.id)])).toEqual([
      [projectKey, 'Custom App', ['archived-1']],
    ]);

    const restoredTask = s({ id: 'archived-1', workingDir, status: 'active' });
    const restoredView = groupSessions([restoredTask], {
      projectAliases: aliases,
      persistentLocalProjects: persistent,
      includeEmptyLocalProjects: false,
    });
    const restoredProjects = filterSidebarProjectNodes(restoredView.projects, { hideEmptyProjects: true });
    expect(restoredProjects.map((p) => [p.projectKey, p.displayName, p.isPersistentLocal, p.sessions.map((row) => row.id)])).toEqual([
      [projectKey, 'Custom App', true, ['archived-1']],
    ]);

    const pinnedOnly = groupSessions([s({ id: 'pinned-1', workingDir, pinnedAt: '2026-10-02T00:00:00Z' })], {
      projectAliases: aliases,
      includePinnedInProjects: true,
      persistentLocalProjects: persistent,
      includeEmptyLocalProjects: false,
    });
    expect(filterSidebarProjectNodes(pinnedOnly.projects, { hideEmptyProjects: true })).toEqual([]);
    expect(filterSidebarProjectNodes(pinnedOnly.projects, { hideEmptyProjects: false }).map((p) => p.sessions)).toEqual([[]]);

    const codexOnly = groupSessions([s({ id: 'codex-1', workingDir, agentKind: 'codex' })], {
      projectAliases: aliases,
      persistentLocalProjects: persistent,
      includeEmptyLocalProjects: false,
    });
    const ccOnly = (row: { agentKind?: string | null }) => (row.agentKind ?? 'cc') === 'cc';
    expect(filterSidebarProjectNodes(codexOnly.projects, { vendorPredicate: ccOnly, hideEmptyProjects: true })).toEqual([]);
    expect(filterSidebarProjectNodes(codexOnly.projects, { vendorPredicate: ccOnly, hideEmptyProjects: false })).toHaveLength(1);
  });
});
