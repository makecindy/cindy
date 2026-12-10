// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { getLastWorkingDir, setLastWorkingDir, useLastLocalWorkingDir } from '../state/lastWorkingDir';

describe('lastWorkingDir', () => {
  afterEach(() => setLastWorkingDir(null));

  it('preserves the active Cindy-managed worktree for cwd-scoped consumers', () => {
    setLastWorkingDir('D:\\projects\\cindy\\.cindy-worktrees\\task-123\\apps\\desktop');
    expect(getLastWorkingDir()).toBe(
      'D:/projects/cindy/.cindy-worktrees/task-123/apps/desktop',
    );

    setLastWorkingDir('/projects/cindy/.xdt-worktrees/task-456/apps/desktop');
    expect(getLastWorkingDir()).toBe('/projects/cindy/.xdt-worktrees/task-456/apps/desktop');
  });

  it('keeps ordinary project directories as the selected project scope', () => {
    setLastWorkingDir('D:\\projects\\cindy\\');
    expect(getLastWorkingDir()).toBe('D:/projects/cindy');
  });

  it.each([
    ['mirrored session', { deviceLinkDeviceId: 'peer-mac' }, undefined],
    ['known route origin without a device on the session snapshot', {}, 'peer-mac'],
    ['SSH session', { remoteHostId: 'ssh-host' }, undefined],
  ] as const)('clears the local project scope for a %s', (_variant, origin, routeDeviceId) => {
    const local = { workspaceKind: 'project', workingDir: 'D:/projects/local' };
    const remote = { workspaceKind: 'project', workingDir: '/Users/example/Code/remote', ...origin };
    const { rerender } = renderHook(
      ({ session, deviceId }) => useLastLocalWorkingDir(true, session, deviceId),
      { initialProps: { session: local, deviceId: undefined as string | undefined } },
    );

    expect(getLastWorkingDir()).toBe(local.workingDir);
    rerender({ session: remote, deviceId: routeDeviceId });
    expect(getLastWorkingDir()).toBeNull();
    rerender({ session: local, deviceId: undefined });
    expect(getLastWorkingDir()).toBe(local.workingDir);
  });

  it('does not let an inactive pane overwrite the scope and clears it for a local dialogue', () => {
    const local = { workspaceKind: 'project', workingDir: 'D:/projects/local' };
    const other = { workspaceKind: 'project', workingDir: 'D:/projects/other' };
    const dialogue = { workspaceKind: 'dialogue', workingDir: 'D:/sessions/dialogue' };
    const { rerender } = renderHook(
      ({ ownsRoute, session }) => useLastLocalWorkingDir(ownsRoute, session),
      { initialProps: { ownsRoute: true, session: local } },
    );

    rerender({ ownsRoute: false, session: other });
    expect(getLastWorkingDir()).toBe(local.workingDir);
    rerender({ ownsRoute: true, session: dialogue });
    expect(getLastWorkingDir()).toBeNull();
  });
});
