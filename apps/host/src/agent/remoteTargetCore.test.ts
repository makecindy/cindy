import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTypedError, typedErrorStatus } from '../typed-error.mjs';
import { assertCreateRemoteTargetSupported, remoteTargetKindOf } from './remoteTargetCore.ts';
import { assertHostSshTaskUnsupported } from './create-runtime-session.ts';
import { assertHostTaskExecutionSupported, isScheduledDeviceAgentTask } from './send-preflight.ts';
import { parseRemoteTargetUnavailable } from '../../../desktop/src/shared/hostRemoteTargets.ts';

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    const typed = parseTypedError(error);
    assert.ok(typed, `expected a typed error, got ${String(error)}`);
    return { ...typed, status: typedErrorStatus(typed.code), kind: parseRemoteTargetUnavailable(typed.message) };
  }
  assert.fail('expected a refusal');
}

test('task creation on another computer, a shared model or SSH is refused with one code that names the target', () => {
  const device = refusal(() => assertCreateRemoteTargetSupported({ agentDeviceId: 'device-b' }));
  assert.deepEqual([device.code, device.status, device.kind], ['UNSUPPORTED_CAPABILITY', 501, 'device']);
  assert.match(device.message, /remote execution/);
  const share = refusal(() => assertCreateRemoteTargetSupported({ agentDeviceId: 'share:abc' }));
  assert.deepEqual([share.code, share.status, share.kind], ['UNSUPPORTED_CAPABILITY', 501, 'share']);
  const ssh = refusal(() => assertCreateRemoteTargetSupported({ remoteHostId: 'fixture', agentDeviceId: 'device-b' }));
  assert.deepEqual([ssh.code, ssh.status, ssh.kind], ['UNSUPPORTED_CAPABILITY', 501, 'ssh']);
  assert.match(ssh.message, /Remote SSH tasks are not yet supported/);
  const legacy = refusal(() => assertHostSshTaskUnsupported({ remoteHostId: 'fixture' }));
  assert.equal(legacy.kind, 'ssh');
});

test('a task on this computer is not affected', () => {
  assert.doesNotThrow(() => assertCreateRemoteTargetSupported({ workingDir: '/tmp/project', agentKind: 'codex' }));
  assert.doesNotThrow(() => assertCreateRemoteTargetSupported({ agentDeviceId: null, remoteHostId: null }));
  assert.equal(remoteTargetKindOf({}), null);
  assert.doesNotThrow(() => assertHostTaskExecutionSupported({ source: 'user' }));
});

test('sending to a remote row is refused with the target type', () => {
  const device = refusal(() => assertHostTaskExecutionSupported({ source: 'user', agentDeviceId: 'device-b' }));
  assert.deepEqual([device.code, device.kind], ['UNSUPPORTED_CAPABILITY', 'device']);
  const share = refusal(() => assertHostTaskExecutionSupported({ source: 'user', agentDeviceId: 'share:abc' }));
  assert.equal(share.kind, 'share');
  const ssh = refusal(() => assertHostTaskExecutionSupported({ source: 'user', remoteHostId: 'fixture' }));
  assert.equal(ssh.kind, 'ssh');
  const teammate = refusal(() => assertHostTaskExecutionSupported({ source: 'bot' }));
  assert.deepEqual([teammate.code, teammate.kind], ['UNSUPPORTED_CAPABILITY', null]);
});

test('a scheduled task sent to one of your own computers still goes through', () => {
  const facts = { source: 'scheduler', agentDeviceId: 'device-b' };
  assert.equal(isScheduledDeviceAgentTask(facts), true);
  assert.doesNotThrow(() => assertHostTaskExecutionSupported(facts, false, false, true));
  const notReady = refusal(() => assertHostTaskExecutionSupported(facts, false, false, false));
  assert.equal(notReady.kind, 'device');
});
