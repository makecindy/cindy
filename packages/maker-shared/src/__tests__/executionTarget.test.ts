import { expect, it } from 'vitest';
import { executionCapabilities, resolveExecutionTarget } from '../executionTarget.js';

it('keeps the model supplier independent of the execution location', () => {
  const draft = { agentDeviceId: 'model', deviceLinkDeviceId: null };
  expect(resolveExecutionTarget(draft, 'ready')).toEqual({ status: 'ready', target: { kind: 'local' } });
  expect(resolveExecutionTarget({ ...draft, deviceLinkDeviceId: 'other' }, 'ready')).toEqual({
    status: 'ready', target: { kind: 'host', deviceId: 'other' },
  });
  const cloud = 'cloud-device-0123456789abcdef01234567';
  expect(resolveExecutionTarget({ ...draft, deviceLinkDeviceId: cloud }, 'ready')).toEqual({
    status: 'ready', target: { kind: 'cloud', deviceId: cloud },
  });
  expect(resolveExecutionTarget({ ...draft, remoteHostId: 'build' }, 'ready')).toEqual({
    status: 'ready', target: { kind: 'ssh', remoteHostId: 'build' },
  });
});

const sharedWorkspace = { shareId: 'share', workingDir: '/repo/app/src', projectRoot: '/repo/app' };

it('keeps a prepared mount on the current Host and uses only the remote paths', () => {
  const prepared = { ...sharedWorkspace, workspaceId: 'workspace', localDir: '/placeholder', agentDeviceId: 'model' };
  expect(resolveExecutionTarget({ sharedWorkspace }, 'ready')).toEqual({ status: 'preparing' });
  expect(resolveExecutionTarget({ sharedWorkspace: prepared }, 'ready')).toStrictEqual({
    status: 'ready', target: { kind: 'shared', ...sharedWorkspace, workspaceId: 'workspace' },
  });
});

it('keeps a legacy workspace usable without inferring a project root from its cwd', () => {
  const legacy = { shareId: 'share', workspaceId: 'workspace', workingDir: '/files' };
  expect(resolveExecutionTarget({ sharedWorkspace: legacy }, 'ready')).toStrictEqual({
    status: 'ready', target: { kind: 'shared', ...legacy },
  });
});

it.each([
  { deviceLinkDeviceId: 'other', remoteHostId: 'build' },
  { deviceLinkDeviceId: 'other', sharedWorkspace },
  { remoteHostId: 'build', sharedWorkspace },
])('rejects simultaneous execution locations %o', selection => {
  expect(resolveExecutionTarget(selection, 'ready')).toEqual({ status: 'conflict' });
});

it('never returns a local target for an invalid or unavailable remote selection', () => {
  for (const selection of [{ deviceLinkDeviceId: 'other' }, { remoteHostId: 'build' }, { sharedWorkspace }]) {
    expect(resolveExecutionTarget(selection, 'unavailable')).toEqual({ status: 'unavailable' });
    expect(resolveExecutionTarget(selection, 'preparing')).toEqual({ status: 'preparing' });
  }
  for (const selection of [
    { remoteHostId: '' },
    { deviceLinkDeviceId: ' ' },
    { sharedWorkspace: { ...sharedWorkspace, workingDir: ' ' } },
    { sharedWorkspace: { ...sharedWorkspace, workspaceId: '' } },
  ]) {
    expect(resolveExecutionTarget(selection, 'ready')).toEqual({ status: 'unavailable' });
  }
});

it('accepts only supported flags explicitly advertised by the shared device', () => {
  expect(executionCapabilities(undefined)).toEqual({});
  expect(executionCapabilities(Object.create({ projectContext: true }))).toEqual({});
  expect(executionCapabilities({ projectContext: 'true', shellTimeout: 1 })).toEqual({});
  expect(executionCapabilities({ shellTimeout: true, projectContext: true, hostToolsOnly: true, backgroundJobs: true }))
    .toEqual({ projectContext: true });
});
