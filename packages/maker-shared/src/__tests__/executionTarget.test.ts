import { expect, it } from 'vitest';
import { executionCapabilities, isHostDeviceId, resolveExecutionTarget, switchesSessionHost } from '../executionTarget.js';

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

it('accepts Host identities without imposing the model supplier alphabet', () => {
  for (const deviceId of ['a', 'device/1', 'desk.2_mac:cn', 'a'.repeat(128)]) {
    expect(isHostDeviceId(deviceId)).toBe(true);
    expect(resolveExecutionTarget({ deviceLinkDeviceId: deviceId }, 'ready')).toEqual({
      status: 'ready', target: { kind: 'host', deviceId },
    });
  }
});

it.each([' host', 'host ', 'host 1', 'host\u00a01', 'host\t1', 'host\n', 'h\0t', 'h\u007ft', 'h\u0085t', 'a'.repeat(129)])(
  'rejects invalid Host identity %# without rewriting it',
  deviceLinkDeviceId => {
    expect(isHostDeviceId(deviceLinkDeviceId)).toBe(false);
    expect(resolveExecutionTarget({ deviceLinkDeviceId }, 'ready')).toEqual({ status: 'unavailable' });
  },
);

it('matches Host SSH alias boundaries and preserves the selected alias', () => {
  for (const remoteHostId of ['build server', 'a'.repeat(256)]) {
    expect(resolveExecutionTarget({ remoteHostId }, 'ready')).toEqual({
      status: 'ready', target: { kind: 'ssh', remoteHostId },
    });
  }
  for (const remoteHostId of [' build', 'build\n', 'a'.repeat(257)]) {
    expect(resolveExecutionTarget({ remoteHostId }, 'ready')).toEqual({ status: 'unavailable' });
  }
});

const workspaceId = '0123456789abcdef'.repeat(4);
const sharedWorkspace = { shareId: 'share', workingDir: '/repo/app/src', projectRoot: '/repo/app' };

it('switches the session Host only for a full computer', () => {
  expect(switchesSessionHost({ kind: 'host', deviceId: 'device/1' })).toBe(true);
  expect(switchesSessionHost({ kind: 'cloud', deviceId: 'cloud-device-0123456789abcdef01234567' })).toBe(true);
  expect(switchesSessionHost({ kind: 'local' })).toBe(false);
  expect(switchesSessionHost({ kind: 'ssh', remoteHostId: 'build' })).toBe(false);
  expect(switchesSessionHost({ kind: 'shared', ...sharedWorkspace, workspaceId })).toBe(false);
});

it('keeps a prepared mount on the current Host and uses only the remote paths', () => {
  const prepared = { ...sharedWorkspace, workspaceId, localDir: '/placeholder', agentDeviceId: 'model' };
  expect(resolveExecutionTarget({ sharedWorkspace }, 'ready')).toEqual({ status: 'preparing' });
  expect(resolveExecutionTarget({ sharedWorkspace: prepared }, 'ready')).toStrictEqual({
    status: 'ready', target: { kind: 'shared', ...sharedWorkspace, workspaceId },
  });
});

it('keeps a legacy workspace usable without inferring a project root from its cwd', () => {
  const legacy = { shareId: 'share', workspaceId, workingDir: '/files' };
  expect(resolveExecutionTarget({ sharedWorkspace: legacy }, 'ready')).toStrictEqual({
    status: 'ready', target: { kind: 'shared', ...legacy },
  });
});

it('preserves share identifiers and remote directory spelling at the binding limits', () => {
  const root = '\\\\server\\team share';
  const longest = '/' + 'a'.repeat(4095);
  for (const binding of [
    { shareId: 'A_1.:@/-', workingDir: root + '\\my project', projectRoot: root, workspaceId },
    { shareId: '9'.repeat(128), workingDir: longest, projectRoot: longest, workspaceId },
    { shareId: '0', workingDir: '/', projectRoot: '/', workspaceId },
  ]) {
    expect(resolveExecutionTarget({ sharedWorkspace: binding }, 'ready')).toStrictEqual({
      status: 'ready', target: { kind: 'shared', ...binding },
    });
  }
});

it('rejects invalid share and workspace identities before exposing a mount', () => {
  for (const shareId of ['', ' share', 'share ', '/share', 'a#b', 'a'.repeat(129)]) {
    expect(resolveExecutionTarget({ sharedWorkspace: { ...sharedWorkspace, shareId, workspaceId } }, 'ready'))
      .toEqual({ status: 'unavailable' });
  }
  for (const invalid of ['workspace', 'g'.repeat(64), '0'.repeat(63), '0'.repeat(65), workspaceId.toUpperCase()]) {
    expect(resolveExecutionTarget({ sharedWorkspace: { ...sharedWorkspace, workspaceId: invalid } }, 'ready'))
      .toEqual({ status: 'unavailable' });
  }
});

it('rejects malformed binding fields without coercing values or treating null as a legacy omission', () => {
  for (const patch of [{ shareId: 1 }, { workspaceId: [workspaceId] }, { workingDir: null }, { projectRoot: null }]) {
    const binding = { ...sharedWorkspace, workspaceId };
    Object.assign(binding, patch);
    expect(resolveExecutionTarget({ sharedWorkspace: binding }, 'ready')).toEqual({ status: 'unavailable' });
  }
});

it.each(['workingDir', 'projectRoot'])('rejects invalid %s before or after preparation', field => {
  for (const path of ['', ' /repo', '/repo ', '/repo\0src', '/' + 'x'.repeat(4096)]) {
    for (const id of [undefined, workspaceId]) {
      const binding = { ...sharedWorkspace, workspaceId: id, [field]: path };
      expect(resolveExecutionTarget({ sharedWorkspace: binding }, 'ready')).toEqual({ status: 'unavailable' });
    }
  }
});

it.each([
  { deviceLinkDeviceId: 'other', remoteHostId: 'build' },
  { deviceLinkDeviceId: 'other', sharedWorkspace },
  { remoteHostId: 'build', sharedWorkspace },
])('rejects simultaneous execution locations %o', selection => {
  expect(resolveExecutionTarget(selection, 'ready')).toEqual({ status: 'conflict' });
  expect(resolveExecutionTarget(selection, 'preparing')).toEqual({ status: 'conflict' });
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
