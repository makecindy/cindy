import { afterEach, describe, expect, it } from 'vitest';

import { getLastWorkingDir, resolveTaskSettingsScope, setLastTaskScope } from '../state/lastWorkingDir';

describe('lastWorkingDir', () => {
  function selectLocalProject(workingDir: string) {
    setLastTaskScope('task', resolveTaskSettingsScope({ workingDir, workspaceKind: 'project' }, 'local'));
  }

  afterEach(() => setLastTaskScope(undefined, { kind: 'device' }));

  it('keeps project paths out of local IPC for linked, pending and SSH tasks', () => {
    const project = { workspaceKind: 'project' as const, workingDir: '/Volumes/work/project' };
    expect(resolveTaskSettingsScope(project, 'remote')).toEqual({ kind: 'remote' });
    expect(resolveTaskSettingsScope({ ...project, deviceLinkDeviceId: 'mac' }, 'local')).toEqual({ kind: 'remote' });
    expect(resolveTaskSettingsScope(project, 'pending')).toEqual({ kind: 'pending' });
    expect(resolveTaskSettingsScope({ ...project, remoteHostId: 'ssh' }, 'local')).toEqual({ kind: 'device' });
  });

  it('preserves the active Cindy-managed worktree for cwd-scoped consumers', () => {
    selectLocalProject('D:\\projects\\cindy\\.cindy-worktrees\\task-123\\apps\\desktop');
    expect(getLastWorkingDir()).toBe(
      'D:/projects/cindy/.cindy-worktrees/task-123/apps/desktop',
    );

    selectLocalProject('/projects/cindy/.xdt-worktrees/task-456/apps/desktop');
    expect(getLastWorkingDir()).toBe('/projects/cindy/.xdt-worktrees/task-456/apps/desktop');
  });

  it('keeps ordinary project directories as the selected project scope', () => {
    selectLocalProject('D:\\projects\\cindy\\');
    expect(getLastWorkingDir()).toBe('D:/projects/cindy');
  });
});
