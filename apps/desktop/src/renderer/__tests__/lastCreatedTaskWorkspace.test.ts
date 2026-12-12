// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  getLastCreatedTaskWorkspace,
  getLastDeviceTaskWorkspace,
  rememberCreatedTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';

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
