// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  getLastCreatedTaskWorkspace,
  getLastDeviceTaskWorkspace,
  rememberCreatedTaskWorkspace,
  rememberDeviceTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';
import { getDraft, patchDraft, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { clearHiddenLocalProjectWorkspace } from '@/state/removedProjectWorkspace';

describe('pending optimistic created task workspace memory', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  afterEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  it('recalls an in-flight optimistic workspace immediately and rolls back to persisted state if creation fails', () => {
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/old-repo',
    });

    const token = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });

    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual({
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-mac')).toEqual({
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });
    expect(getLastCreatedTaskWorkspace('owner-b')).toBeNull();

    endPendingCreatedTaskWorkspace(token);
    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual({
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/old-repo',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-mac')).toBeNull();
  });

  it('keeps the latest concurrent pending workspace active when an older one finishes first', () => {
    const first = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/first',
    });
    const second = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/second',
    });

    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBe('/local/second');
    endPendingCreatedTaskWorkspace(first);
    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBe('/local/second');
    endPendingCreatedTaskWorkspace(second);
    expect(getLastCreatedTaskWorkspace('owner-a')).toBeNull();
  });
});

describe('removed local project workspace', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
    setNewMakerDraftOwner('owner-a');
  });

  afterEach(() => {
    setNewMakerDraftOwner(null);
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  it('clears the matching Windows project from the draft and both memories', () => {
    const removed = 'D:/Work/Cindy';
    const workspace = { deviceId: null, deviceName: null, remoteHostId: null, workingDir: removed };
    rememberCreatedTaskWorkspace('owner-a', workspace);
    rememberDeviceTaskWorkspace('owner-a', 'computer-b', { remoteHostId: null, workingDir: removed });
    rememberCreatedTaskWorkspace('owner-b', workspace);
    patchDraft({ workingDir: removed, explicitNoProject: false });
    const pending = beginPendingCreatedTaskWorkspace('owner-a', workspace);

    clearHiddenLocalProjectWorkspace('owner-a', ['local:d:/WORK/CINDY/'], 'win32');

    expect(getDraft()).toMatchObject({ workingDir: null, explicitNoProject: true });
    expect(getLastCreatedTaskWorkspace('owner-a')).toMatchObject({ workingDir: null });
    endPendingCreatedTaskWorkspace(pending);
    expect(getLastCreatedTaskWorkspace('owner-a')).toMatchObject({ workingDir: null });
    expect(getLastDeviceTaskWorkspace('owner-a', null)).toEqual({ remoteHostId: null, workingDir: null });
    expect(getLastDeviceTaskWorkspace('owner-a', 'computer-b')?.workingDir).toBe(removed);
    expect(getLastDeviceTaskWorkspace('owner-b', null)?.workingDir).toBe(removed);
  });

  it('preserves a newer project on the same computer when clearing the older last-created project', () => {
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null, deviceName: null, remoteHostId: null, workingDir: '/work/removed',
    });
    rememberDeviceTaskWorkspace('owner-a', null, { remoteHostId: null, workingDir: '/work/kept' });
    patchDraft({ workingDir: '/work/kept', explicitNoProject: false });

    clearHiddenLocalProjectWorkspace('owner-a', ['local:/work/removed'], 'darwin');

    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBeNull();
    expect(getLastDeviceTaskWorkspace('owner-a', null)?.workingDir).toBe('/work/kept');
    expect(getDraft()).toMatchObject({ workingDir: '/work/kept', explicitNoProject: false });
  });

  it('preserves an SSH project with the same path as the hidden local project', () => {
    const workspace = { deviceId: null, deviceName: null, remoteHostId: 'ssh-host', workingDir: '/work/project' };
    rememberCreatedTaskWorkspace('owner-a', workspace);
    patchDraft({ ...workspace, explicitNoProject: false });

    clearHiddenLocalProjectWorkspace('owner-a', ['local:/work/project'], 'darwin');

    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual(workspace);
    expect(getLastDeviceTaskWorkspace('owner-a', null)).toEqual({ remoteHostId: 'ssh-host', workingDir: '/work/project' });
    expect(getDraft()).toMatchObject({ remoteHostId: 'ssh-host', workingDir: '/work/project' });
  });
});
