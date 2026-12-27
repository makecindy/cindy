// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  consumeNewMakerWorkspaceTargetRequest,
  makeProjectNewMakerRouteState,
  readNewMakerWorkspaceTargetRequest,
} from '@/features/cc-agent/lib/newMakerRouteState';
import { groupSessions, type ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import type { Session } from '@/lib/ccAgent.types';
import { getLastDeviceTaskWorkspace, rememberDeviceTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { getDraft, patchDraft, rebaseDraftFromStorage, setNewMakerDraftOwner } from '@/state/newMakerDraft';

const OWNER_ID = 'ssh-directory-test-owner';
const PLAIN = '/srv/work/project';
const SPACED = '/srv/work/project ';

function openProject(project: ProjectNode) {
  rememberDeviceTaskWorkspace(OWNER_ID, null, { remoteHostId: project.remoteHostId, workingDir: project.workingDir });
  return makeProjectNewMakerRouteState({
    deviceId: null, deviceName: null, remoteHostId: project.remoteHostId, workingDir: project.workingDir,
  });
}

function projects(...entries: Array<Partial<Session> & { workingDir: string }>) {
  return groupSessions(entries.map((entry, index) => ({
    id: `task-${index}`, title: 'Fixture', status: 'active', workspaceKind: 'project', agentKind: 'codex',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    userSendAt: '2026-01-01T00:00:00.000Z', ...entry,
  } as Session))).projects;
}

function request(target: { workingDir: unknown; remoteHostId?: unknown; deviceId?: string | null }) {
  return readNewMakerWorkspaceTargetRequest({ workspaceTargetRequest: {
    requestId: 'fixture', deviceId: null, deviceName: null, explicitNoProject: false, ...target,
  } });
}

describe('new task directory from a sidebar project', () => {
  beforeEach(() => {
    localStorage.clear();
    setDataOwnerGeneration(OWNER_ID);
    setNewMakerDraftOwner(OWNER_ID);
    rebaseDraftFromStorage();
  });

  afterEach(() => {
    setNewMakerDraftOwner(null);
    setDataOwnerGeneration(null);
    localStorage.clear();
  });

  it('keeps same-parent SSH projects apart from the project list to the draft', () => {
    const nodes = projects(
      { workingDir: PLAIN, remoteHostId: 'host-a' },
      { workingDir: SPACED, remoteHostId: 'host-a' },
      { workingDir: SPACED, remoteHostId: 'host-b' },
    );
    expect(nodes).toHaveLength(3);
    for (const node of nodes) {
      const target = readNewMakerWorkspaceTargetRequest(openProject(node));
      expect(target).toMatchObject({ deviceId: null, remoteHostId: node.remoteHostId, workingDir: node.workingDir });
      patchDraft({ workingDir: target!.workingDir, remoteHostId: target!.remoteHostId, deviceLinkDeviceId: null });
      expect(getDraft()).toMatchObject({ remoteHostId: node.remoteHostId, workingDir: node.workingDir });
      expect(getLastDeviceTaskWorkspace(OWNER_ID, null)).toEqual({
        remoteHostId: node.remoteHostId, workingDir: node.workingDir,
      });
    }
    expect(new Set(nodes.map(node => `${node.remoteHostId}:${node.workingDir}`)).size).toBe(3);
  });

  it('drops a consumed request', () => {
    const [node] = projects({ workingDir: SPACED, remoteHostId: 'host-a' });
    const state = openProject(node);
    expect(readNewMakerWorkspaceTargetRequest(state)?.workingDir).toBe(SPACED);
    expect(readNewMakerWorkspaceTargetRequest(consumeNewMakerWorkspaceTargetRequest(state))).toBeNull();
  });

  it.each([
    { label: 'plain SSH', remoteHostId: 'host-a', workingDir: PLAIN, expected: PLAIN },
    { label: 'local', remoteHostId: null, workingDir: SPACED, expected: PLAIN },
    { label: 'blank SSH host', remoteHostId: '  ', workingDir: SPACED, expected: PLAIN },
    { label: 'linked device', deviceId: 'device-a', workingDir: SPACED, expected: PLAIN },
    { label: 'device sharing an SSH host id', deviceId: 'host-a', remoteHostId: 'host-a', workingDir: SPACED, expected: PLAIN },
    { label: 'SSH path with a leading space', remoteHostId: 'host-a', workingDir: ` ${PLAIN} `, expected: PLAIN },
    { label: 'SSH path that is not a POSIX absolute path', remoteHostId: 'host-a', workingDir: 'project ', expected: 'project' },
  ])('keeps the existing handling for $label', ({ label: _label, expected, ...target }) => {
    const state = makeProjectNewMakerRouteState(target);
    expect(state.workspaceTargetRequest.workingDir).toBe(expected);
    expect(readNewMakerWorkspaceTargetRequest(state)?.workingDir).toBe(expected);
  });

  it('still rejects blank and malformed SSH targets', () => {
    for (const workingDir of ['', '   ', '\t\n', 7, undefined]) {
      expect(request({ workingDir, remoteHostId: 'host-a' })).toBeNull();
    }
    expect(request({ workingDir: SPACED, remoteHostId: '  ' })).toBeNull();
    expect(request({ workingDir: SPACED, remoteHostId: 'host-a', deviceId: 'device-a' })).toBeNull();
    expect(readNewMakerWorkspaceTargetRequest(
      makeProjectNewMakerRouteState({ workingDir: '   ', remoteHostId: 'host-a' }),
    )).toBeNull();
    expect(request({ workingDir: SPACED })?.workingDir).toBe(PLAIN);
  });
});
