import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildDocModeSwitchProjects,
  projectFilesRoute,
  hasSwitchableDocModeProject,
  resolveDocModeFilesSession,
  shouldIgnoreDocModeProjectSwitch,
} from '@/features/cc-agent/workdir-browse/lib/docModeSwitchProjects';
import type { Session } from '@/lib/ccAgent.types';

const routeSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'WorkdirBrowseRoute.tsx'),
  'utf8',
);

const sidebarBrowseSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'WorkdirBrowseSidebar.tsx'),
  'utf8',
);

const dirtyConfirmSource = readFileSync(
  resolve(
    __dirname,
    '..',
    'features',
    'cc-agent',
    'workdir-browse',
    'hooks',
    'useConfirmSwitchAwayIfDirty.ts',
  ),
  'utf8',
);

const fileContentSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'workdir-browse', 'hooks', 'useFileContent.ts'),
  'utf8',
);

let sessionSeq = 0;
function session(partial: Partial<Session>): Session {
  sessionSeq += 1;
  const updatedAt = partial.updatedAt ?? `2026-06-15T00:00:${String(sessionSeq).padStart(2, '0')}.000Z`;
  return {
    id: partial.id ?? `s-${sessionSeq}`,
    userId: 'u',
    title: partial.title ?? `session ${sessionSeq}`,
    workingDir: partial.workingDir !== undefined ? partial.workingDir : '/repo/app',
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
    userSendAt: partial.userSendAt ?? updatedAt,
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    remoteHostId: partial.remoteHostId ?? null,
    extraDirs: partial.extraDirs ?? [],
    createdAt: partial.createdAt ?? updatedAt,
    updatedAt,
    _count: partial._count,
  };
}

describe('workdir browse remote safety', () => {
  it('opens the file tree on the selected project host even with identical task IDs and paths', () => {
    const local = session({ id: 'same' });
    const ssh = { ...local, id: 'ssh', remoteHostId: 'builder' };
    const studio = { ...local, deviceLinkDeviceId: 'studio' };
    const other = { ...local, deviceLinkDeviceId: 'laptop' };
    const rows = [local, other, ssh, studio];
    const project = { projectKey: 'device:studio:/repo/app', sessions: [studio] };
    expect(projectFilesRoute(project, 'same', rows)).toBe('/cc-agent/files/same?device=studio');
    expect(projectFilesRoute({ projectKey: 'remote:builder:/repo/app', sessions: [ssh] }, 'same', rows))
      .toBe('/cc-agent/files/ssh');
    expect(resolveDocModeFilesSession([local], 'same', [other, studio], 'studio')).toBe(studio);
    expect(resolveDocModeFilesSession([local], 'same', [other], 'studio')).toBeNull();
  });

  it('routes remote sessions through the remote file-service instead of local fs', () => {
    expect(routeSource).toContain('const remoteHostId = deviceId ? null : currentSession?.remoteHostId ?? null');
    expect(routeSource).toContain('useFileContent(browsableWorkdir, selectedPath, remoteHostId, deviceId)');
    expect(routeSource).toContain('remoteHostId={remoteHostId}');
    expect(routeSource).toContain('deviceId={deviceId}');
    const treeCall = sidebarBrowseSource.match(/useFileTree\(\{[^}]*\}/)?.[0] ?? '';
    expect(treeCall).toContain('workdir');
    expect(treeCall).toContain('remoteHostId');
    expect(treeCall).toContain('deviceId');
    expect(sidebarBrowseSource).toContain('useProjectFileList(workdir, remoteHostId, deviceId, {');
    expect(sidebarBrowseSource).toContain('remoteHostId || deviceId ? undefined : handleRevealInFolder');
  });

  it('opens a Windows device project using a task with another path spelling', () => {
    const task = { ...session({ id: 'first', workingDir: 'c:/work/test' }), deviceLinkDeviceId: 'studio' };
    const other = { ...task, deviceLinkDeviceId: 'laptop' };
    const project = { projectKey: 'device:studio:C:/Work/Test', sessions: [task] };
    expect(projectFilesRoute(project, 'first', [other], 'darwin')).toBe('/cc-agent/files/first?device=studio');
    expect(projectFilesRoute({ ...project, sessions: [] }, 'first', [other], 'darwin')).toBeNull();

    const uncTask = { ...session({ id: 'unc-1', workingDir: '//server/share/app' }), deviceLinkDeviceId: 'studio' };
    const uncProject = { projectKey: 'device:studio://Server/Share/App', sessions: [uncTask] };
    const winScope = { localPlatform: 'darwin', remotePlatforms: new Map([['studio', { platform: 'win32' }]]) };
    const linuxScope = { localPlatform: 'darwin', remotePlatforms: new Map([['studio', { platform: 'linux' }]]) };
    expect(projectFilesRoute(uncProject, 'unc-1', [uncTask], winScope)).toBe('/cc-agent/files/unc-1?device=studio');
    expect(projectFilesRoute(uncProject, 'unc-1', [uncTask], linuxScope)).toBeNull();
  });

  it('uses project identity with platform comparison scope when listing same-project session tabs', () => {
    expect(routeSource).toContain('projectIdentityKeyForSession');
    expect(routeSource).toContain('projectKeyComparisonKey');
  });

  it('only offers local projects with active sessions in the doc-mode project switcher', () => {
    const projects = buildDocModeSwitchProjects([
      session({ id: 'active-local', workingDir: '/repo/app' }),
      session({ id: 'archived-local', workingDir: '/repo/old', status: 'archived' }),
      session({ id: 'active-remote', workingDir: '/repo/remote', remoteHostId: 'host-1' }),
      session({ id: 'empty-workdir', workingDir: null }),
      session({
        id: 'active-dialogue',
        workingDir: '/repo/dialogue-scratch',
        workspaceKind: 'dialogue',
      }),
    ]);

    expect(projects).toEqual([
      {
        projectKey: 'local:/repo/app',
        displayName: 'app',
        sessionId: 'active-local',
        activeSessionCount: 1,
      },
    ]);
  });

  it('merges Windows project casings in the doc-mode switcher', () => {
    const projects = buildDocModeSwitchProjects([
      session({ id: 'upper', workingDir: 'D:/AI/Project', updatedAt: '2026-06-15T00:00:00.000Z' }),
      session({ id: 'lower', workingDir: 'd:/ai/project', updatedAt: '2026-06-15T00:00:01.000Z' }),
    ], 'win32');

    expect(projects).toEqual([
      {
        projectKey: 'local:d:/ai/project',
        displayName: 'project',
        sessionId: 'lower',
        activeSessionCount: 2,
      },
    ]);
  });

  it('does not merge Windows project casings in the doc-mode switcher on non-Windows', () => {
    const projects = buildDocModeSwitchProjects([
      session({ id: 'upper', workingDir: 'D:/AI/Project', updatedAt: '2026-06-15T00:00:00.000Z' }),
      session({ id: 'lower', workingDir: 'd:/ai/project', updatedAt: '2026-06-15T00:00:01.000Z' }),
    ], 'darwin');

    expect(projects).toHaveLength(2);
  });

  it('uses the remote device platform when merging device project casings', () => {
    const upper = {
      ...session({ id: 'studio-upper', workingDir: '//Server/Share/App', updatedAt: '2026-06-15T00:00:00.000Z' }),
      deviceLinkDeviceId: 'studio',
    };
    const lower = {
      ...session({ id: 'studio-lower', workingDir: '//server/share/app', updatedAt: '2026-06-15T00:00:01.000Z' }),
      deviceLinkDeviceId: 'studio',
    };
    const windowsStudio = {
      localPlatform: 'darwin',
      remotePlatforms: new Map([['studio', { platform: 'win32' }]]),
    };
    const posixStudio = {
      localPlatform: 'win32',
      remotePlatforms: new Map([['studio', { platform: 'linux' }]]),
    };

    expect(buildDocModeSwitchProjects([upper, lower], windowsStudio)).toHaveLength(1);
    expect(buildDocModeSwitchProjects([upper, lower], posixStudio)).toHaveLength(2);
  });

  it('includes pinned active sessions when building doc-mode switch projects', () => {
    const projects = buildDocModeSwitchProjects([
      session({
        id: 'pinned-only',
        workingDir: '/repo/pinned-only',
        pinnedAt: '2026-06-15T00:00:00.000Z',
      }),
      session({
        id: 'mixed-unpinned',
        workingDir: '/repo/mixed',
        updatedAt: '2026-06-15T00:00:01.000Z',
      }),
      session({
        id: 'mixed-pinned-newer',
        workingDir: '/repo/mixed',
        pinnedAt: '2026-06-15T00:00:00.000Z',
        updatedAt: '2026-06-15T00:00:02.000Z',
      }),
    ]);

    expect(projects.find((p) => p.projectKey === 'local:/repo/pinned-only')).toMatchObject({
      sessionId: 'pinned-only',
      activeSessionCount: 1,
    });
    expect(projects.find((p) => p.projectKey === 'local:/repo/mixed')).toMatchObject({
      sessionId: 'mixed-pinned-newer',
      activeSessionCount: 2,
    });
  });

  it('treats the checkmarked current project as a no-op even when another session is first', () => {
    expect(
      shouldIgnoreDocModeProjectSwitch(
        {
          projectKey: 'local:/repo/app',
          displayName: 'app',
          sessionId: 'most-recent-session',
          activeSessionCount: 2,
        },
        'local:/repo/app',
        'currently-browsed-session',
      ),
    ).toBe(true);
  });

  it('shows the doc-mode switcher when the only listed project is not current', () => {
    const projects = [
      {
        projectKey: 'local:/repo/active-target',
        displayName: 'active-target',
        sessionId: 'active-target-session',
        activeSessionCount: 1,
      },
    ];

    expect(
      hasSwitchableDocModeProject(
        projects,
        'local:/repo/archived-current',
        'archived-current-session',
      ),
    ).toBe(true);
    expect(
      hasSwitchableDocModeProject(
        projects,
        'local:/repo/active-target',
        'active-target-session',
      ),
    ).toBe(false);
  });

  it('resolves doc-mode file sessions from the all-session bucket', () => {
    const archivedCurrent = session({
      id: 'archived-current-session',
      workingDir: '/repo/archived-current',
      status: 'archived',
    });
    const activeTarget = session({
      id: 'active-target-session',
      workingDir: '/repo/active-target',
      status: 'active',
    });
    const archivedFilteredSessions = [archivedCurrent];
    const allSessions = [archivedCurrent, activeTarget];

    expect(
      resolveDocModeFilesSession(archivedFilteredSessions, 'active-target-session'),
    ).toBeNull();
    expect(resolveDocModeFilesSession(allSessions, 'active-target-session')).toBe(activeTarget);
  });

  it('uses null instead of path-like sentinels for navigation-away dirty checks', () => {
    expect(sidebarBrowseSource).not.toContain('__switch_project__');
    expect(sidebarBrowseSource).not.toContain('__nav-away__');
    expect(sidebarBrowseSource).toContain('confirmSwitchAway(currentSelectedFile, null)');
    expect(dirtyConfirmSource).toContain('nextRelPath: string | null');
  });

  it('keeps empty workdir from reading local files', () => {
    expect(fileContentSource).toContain('if (!workdir || !relPath)');
  });

  it('文件树标题图标钮带可见的键盘焦点环', () => {
    const source = readFileSync(
      resolve(
        __dirname,
        '..',
        'features',
        'cc-agent',
        'workdir-browse',
        'fileTreeHeaderButtonClass.ts',
      ),
      'utf8',
    );
    expect(source).toContain('focus-visible:outline-none');
    expect(source).toContain('focus-visible:ring-2');
    expect(source).toContain('focus-visible:ring-[var(--focus-ring)]');
  });

  it('persists expanded-set rename under the effective reveal scope', () => {
    expect(sidebarBrowseSource).toContain(
      'const scopedShowIgnoredDirs = showIgnoredDirs && tree.showIgnoredDirsSupported !== false;',
    );
    expect(sidebarBrowseSource).not.toMatch(/loadExpandedSet\(workdir, \{ showIgnoredDirs \}\)/);
    expect(sidebarBrowseSource).not.toMatch(/saveExpandedSet\(workdir, next, \{ showIgnoredDirs \}\)/);
  });
});
