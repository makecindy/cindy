import { describe, expect, it } from 'vitest';
import {
  buildWorkerRequest,
  createWorkerDraft,
  workerCreationIssue,
  type ExecutionDeviceOption,
  type WorkerDraftValues,
} from '../workerFormDraft';
import { restoreWorkerTeamFavoriteMember, snapshotWorkerTeamMember } from '../workerTeamFavoriteDraft';

const macOSDevice: ExecutionDeviceOption = {
  deviceId: 'mac-mini',
  name: 'Mac mini',
  platform: 'darwin',
  supported: true,
};

function draftWithRemoteDir(remoteDir: string): WorkerDraftValues {
  return {
    ...createWorkerDraft(false),
    executionDeviceId: macOSDevice.deviceId,
    remoteDirMode: 'path',
    remoteDir,
    initialTask: 'do it',
  };
}

function requestFor(remoteDir: string) {
  return buildWorkerRequest(draftWithRemoteDir(remoteDir), {
    role: 'developer',
    submittedTask: 'do it',
    followingPermission: false,
    executionDevice: macOSDevice,
    remoteDirMode: 'path',
    agentLocationSelectable: false,
    activePluginEngine: null,
    modelGroupsAllowed: false,
    usingCompanionDefaults: false,
    submitProviderId: null,
    currentModelSupportsFast: false,
  });
}

function availabilityFor(): Parameters<typeof workerCreationIssue>[1] {
  return {
    role: 'developer',
    companion: null,
    companionLaunch: false,
    companionHasContext: false,
    projectReady: true,
    executionDevice: macOSDevice,
    executionDeviceUnavailable: false,
    remoteDirMode: 'path',
    permissionSupported: true,
    pluginEngineAvailable: false,
    agentLocationUnsendable: false,
    customModelGroup: false,
    customModelGroupAvailable: false,
    modelAvailable: true,
  };
}

describe('remote Worker directory submission', () => {
  it('preserves trailing spaces on a POSIX directory selected from the other computer', () => {
    const selected = '/Users/demo/Interview ';
    expect(requestFor(selected).workingDir).toBe(selected);
  });

  it('keeps trimming manual and Windows paths and removes other trailing whitespace', () => {
    expect(requestFor(' /Users/demo/Interview ').workingDir).toBe('/Users/demo/Interview');
    expect(requestFor('  C:\\Users\\demo\\Interview  ').workingDir).toBe('C:\\Users\\demo\\Interview');
    expect(requestFor('/Users/demo/Interview\t').workingDir).toBe('/Users/demo/Interview');
    expect(requestFor('/Users/demo/Interview\u00a0').workingDir).toBe('/Users/demo/Interview');
    expect(requestFor('/Users/demo/Interview\n').workingDir).toBe('/Users/demo/Interview');
  });

  it('accepts a selected POSIX directory ending with a space', () => {
    const selected = '/Users/demo/Interview ';
    expect(workerCreationIssue(draftWithRemoteDir(selected), availabilityFor())).toBeNull();
  });

  it('treats a whitespace-only directory as not selected', () => {
    expect(workerCreationIssue(draftWithRemoteDir('   '), availabilityFor())).toBe('settings');
  });

  it('keeps the selected remote directory in a saved team', () => {
    const selected = '/Users/demo/Interview ';
    const snapshot = snapshotWorkerTeamMember(draftWithRemoteDir(selected));
    expect(snapshot.workingDir).toBe(selected);
    expect(restoreWorkerTeamFavoriteMember(snapshot).remoteDir).toBe(selected);
  });
});
